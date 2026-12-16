import 'server-only';

import { mailDelivery } from '@jambo-finance/mail/delivery-schema';
import { replacementNeededSourceId, reviewReadySourceId } from '@jambo-finance/mail/queue';
import { and, desc, eq, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user } from '../../database/authentication';
import { filingPracticeEvent } from '../../database/tax-filing-case-filing';
import { taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakePageRequest as pageRequest, taxFilingCaseIntakePageResponse as pageResponse } from '../../database/tax-filing-case-intake-submissions';
import { preparationFactReviewGrant as replacementGrant } from '../../database/tax-filing-case-preparation';
import { reviewedReturnEvent, reviewedReturnVersion } from '../../database/tax-filing-case-reviewed-return';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { withWorkspaceActor } from '../staff-workspace/access';
import { filingHistoryStaffGrantPredicate } from './filing-attempts';
import { assertIntakeReviewGrant, readPreparationIntakeSubmissionInTransaction } from './intake-submissions';
import { assertPreparationFactAssignment, preparationFactEligibilityPredicate, readPreparationFactEnrollment } from './preparation-pickup';
import { readCurrentReviewedReturnClientGrantInTransaction, reviewedReturnClientGrantPredicate } from './reviewed-return';
import { accessDenied, accountId, inputObject, lockTaxFilingCase, uuid, type TaxFilingCaseTransaction } from './transactions';

const noticeKinds = ['review-ready', 'replacement-needed', 'filing-update'] as const;
type NoticeKind = typeof noticeKinds[number];
type NoticeStatus = 'failed' | 'needs-review';
type NoticeIssue = Readonly<{ kind: NoticeKind; status: NoticeStatus }>;
type NoticeScope = Readonly<{ sourceId: string; predicate: SQL<boolean> }>;

/** The mounted route supplies only the explicitly enabled fictional case. */
export type PreparationNoticeIssuesPolicy = Readonly<{
  taxFilingCaseId: string;
  reviewedReturnStaffRead?: (caseId: string, staffUserId: string, membershipRevision: number) => SQL<boolean>;
  filingPracticeEnabled?: true;
}>;

const deliveryStatus = sql<NoticeStatus | null>`CASE
  WHEN ${mailDelivery.state} = 'sending' AND ${mailDelivery.leaseExpiresAt} <= clock_timestamp() THEN 'needs-review'
  WHEN ${mailDelivery.state} IN ('pending', 'failed') AND ${mailDelivery.lastFailureCode} = 'transport-failed' THEN 'needs-review'
  WHEN ${mailDelivery.state} = 'failed' AND ${mailDelivery.lastFailureCode} IN
    ('payload-invalid', 'attempts-exhausted', 'eligibility-unavailable', 'interrupted') THEN 'failed'
  ELSE NULL END`;

function currentReviewSubmission(caseId: string, submissionId: string, clientGrantId: string, eventId: string) {
  return sql<boolean>`${mailDelivery.caseReturnClientGrantId} = ${clientGrantId}
    AND EXISTS (SELECT 1 FROM ${reviewedReturnEvent}
      JOIN ${reviewedReturnVersion} ON ${reviewedReturnVersion.caseId} = ${reviewedReturnEvent.caseId}
        AND ${reviewedReturnVersion.id} = ${reviewedReturnEvent.returnVersionId}
      WHERE ${reviewedReturnEvent.caseId} = ${caseId} AND ${reviewedReturnVersion.sourceSubmissionId} = ${submissionId}
        AND ${reviewedReturnEvent.id} = ${eventId} AND ${reviewedReturnEvent.id} = ${mailDelivery.caseReturnReviewEventId}
        AND ${reviewedReturnEvent.returnVersionId} = ${mailDelivery.caseReturnVersionId}
        AND ${reviewedReturnEvent.reviewRevision} = ${mailDelivery.caseReturnReviewRevision}
        AND ${reviewedReturnEvent.action} = 'approve' AND ${reviewedReturnEvent.phase} = 'approved'
        AND ${reviewedReturnEvent.actorKind} = 'staff')`;
}

function currentReplacement(caseId: string, requestId: string, submissionId: string, ownerId: string, assignmentId: string,
  staffUserId: string, membershipRevision: number) {
  return sql<boolean>`${mailDelivery.caseReplacementRequestId} = ${requestId}
    AND EXISTS (SELECT 1 FROM ${pageRequest}
      JOIN ${replacementGrant} ON ${replacementGrant.id} = ${pageRequest.grantId}
      WHERE ${pageRequest.id} = ${mailDelivery.caseReplacementRequestId}
        AND ${pageRequest.taxFilingCaseId} = ${caseId} AND ${pageRequest.submissionId} = ${submissionId}
        AND ${pageRequest.clientUserId} = ${ownerId} AND ${pageRequest.assignmentId} = ${assignmentId}
        AND ${pageRequest.requestingUserId} = ${staffUserId} AND ${pageRequest.membershipRevision} = ${membershipRevision}
        AND ${replacementGrant.canRequestReplacement} AND ${replacementGrant.revokedAt} IS NULL
        AND ${replacementGrant.grantedAt} <= clock_timestamp() AND ${replacementGrant.expiresAt} > clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM ${pageResponse} WHERE ${pageResponse.taxFilingCaseId} = ${caseId}
          AND ${pageResponse.replacementRequestId} = ${pageRequest.id} AND ${pageResponse.kind} = 'send'))`;
}

function currentFederalAcceptance(caseId: string, clientGrantId: string) {
  const release = alias(filingPracticeEvent, 'notice_release');
  const observation = filingPracticeEvent;
  return sql<boolean>`${mailDelivery.caseReturnClientGrantId} = ${clientGrantId}
    AND EXISTS (SELECT 1 FROM ${filingPracticeEvent}
      JOIN ${filingPracticeEvent} AS ${release} ON ${release.caseId} = ${observation.caseId} AND ${release.jurisdiction} = ${observation.jurisdiction}
        AND ${release.id} = ${observation.attemptId} AND ${release.attemptNumber} = ${observation.attemptNumber}
        AND ${release.artifactVersionId} = ${observation.artifactVersionId}
        AND ${release.returnVersionId} = ${observation.returnVersionId} AND ${release.reviewRevision} = ${observation.reviewRevision}
        AND ${release.action} = 'release'
      WHERE ${observation.caseId} = ${caseId} AND ${observation.jurisdiction} = 'federal'
        AND ${observation.id} = ${mailDelivery.sourceId} AND ${observation.action} = 'observe' AND ${observation.status} = 'ACCEPTED')`;
}

function currentRecipient(caseId: string, ownerId: string) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    JOIN ${taxFilingCaseClientAccess} ON ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
      AND ${taxFilingCaseClientAccess.userId} = ${taxFilingCase.createdByUserId}
    JOIN ${user} ON ${user.id} = ${taxFilingCase.createdByUserId} AND ${user.emailVerified}
    WHERE ${taxFilingCase.id} = ${caseId} AND ${taxFilingCase.createdByUserId} = ${ownerId}
      AND ${taxFilingCase.taxYear} = 2026 AND ${taxFilingCase.serviceCode} = 'individual_return'
      AND ${taxFilingCaseClientAccess.revokedAt} IS NULL
      AND ${taxFilingCaseClientAccess.revision} = ${mailDelivery.membershipRevision})`;
}

function deliveryScope(kind: NoticeKind, scope: NoticeScope) {
  return and(eq(mailDelivery.kind, kind), eq(mailDelivery.sourceId, scope.sourceId), scope.predicate);
}

async function currentIssues(transaction: TaxFilingCaseTransaction, caseId: string, ownerId: string,
  scopes: ReadonlyMap<NoticeKind, NoticeScope>) {
  if (!scopes.size) return [];
  // The existing unique kind/source index admits at most one row per event.
  const rows = await transaction.select({ kind: mailDelivery.kind, status: deliveryStatus })
    .from(mailDelivery).where(and(eq(mailDelivery.taxFilingCaseId, caseId), eq(mailDelivery.requesterUserId, ownerId),
      currentRecipient(caseId, ownerId), or(...[...scopes].map(([kind, scope]) => deliveryScope(kind, scope)))));
  const byKind = new Map(rows.map(({ kind, status }) => [kind, status]));
  return noticeKinds.flatMap((kind): NoticeIssue[] => {
    const status = byKind.get(kind);
    return status === 'failed' || status === 'needs-review' ? [{ kind, status }] : [];
  });
}

async function findCurrentPostSendNoticeEvents(transaction: TaxFilingCaseTransaction, caseId: string, policy: PreparationNoticeIssuesPolicy) {
  const approvalId = policy.reviewedReturnStaffRead ? sql`(SELECT ${reviewedReturnEvent.id} FROM ${reviewedReturnEvent}
    WHERE ${reviewedReturnEvent.caseId} = ${caseId} ORDER BY ${reviewedReturnEvent.reviewRevision} DESC LIMIT 1)` : sql`NULL`;
  const federalId = policy.filingPracticeEnabled ? sql`(SELECT ${filingPracticeEvent.id} FROM ${filingPracticeEvent}
    WHERE ${filingPracticeEvent.caseId} = ${caseId} AND ${filingPracticeEvent.jurisdiction} = 'federal'
      ORDER BY ${filingPracticeEvent.attemptNumber} DESC, ${filingPracticeEvent.revision} DESC LIMIT 1)` : sql`NULL`;
  const { rows: [row] } = await transaction.execute<{ approval_id: string | null; federal_id: string | null }>(
    sql`SELECT ${approvalId} AS approval_id, ${federalId} AS federal_id`);
  return row;
}

/** Read only this signed-in Staff member's current assigned worksheet. The
 * caller never supplies an event or delivery identifier. No mail can be sent here. */
export function readPreparationNoticeIssues(headers: Headers, value: unknown, policy: PreparationNoticeIssuesPolicy) {
  const input = inputObject(value, ['taxFilingCaseId', 'submissionId', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const caseId = uuid(input.taxFilingCaseId), submissionId = uuid(input.submissionId);
  if (caseId !== policy.taxFilingCaseId) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, {
    expectedViewer: { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) },
    async completionCheck(context) {
      if (!completion) accessDenied();
      await assertIntakeReviewGrant(context, [caseId]);
      return completion;
    },
  }, async context => {
    const { transaction, binding, membership } = context;
    if (!membership) accessDenied();
    const enrollment = await readPreparationFactEnrollment(context);
    const filing = await lockTaxFilingCase(transaction, caseId, false);
    const state = filing.workflowState;
    if (filing.taxYear !== 2026 || state !== 'PREP_IN_PROGRESS' && state !== 'CLIENT_ACTION_REQUIRED') accessDenied();
    const { assignmentId } = await assertPreparationFactAssignment(context, caseId, enrollment, state);
    const [latest] = await transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id })
      .from(taxFilingCaseGuidedIntakeHandoff).where(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, caseId))
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1);
    if (latest?.id !== submissionId) accessDenied();
    const { submission } = await readPreparationIntakeSubmissionInTransaction(context, caseId, submissionId);
    const ownerId = submission.review.viewerUserId;
    const scopes = new Map<NoticeKind, NoticeScope>();
    if (state === 'CLIENT_ACTION_REQUIRED') {
      const pending = await transaction.select({ id: pageRequest.id }).from(pageRequest)
        .where(and(eq(pageRequest.taxFilingCaseId, caseId), eq(pageRequest.submissionId, submissionId), eq(pageRequest.assignmentId, assignmentId),
          sql`NOT EXISTS (SELECT 1 FROM ${pageResponse} WHERE ${pageResponse.taxFilingCaseId} = ${caseId}
            AND ${pageResponse.replacementRequestId} = ${pageRequest.id} AND ${pageResponse.kind} = 'send')`)).limit(2);
      if (pending.length === 1) scopes.set('replacement-needed', { sourceId: replacementNeededSourceId(pending[0].id, ownerId),
        predicate: currentReplacement(caseId, pending[0].id, submissionId, ownerId, assignmentId, binding.userId, membership.revision) });
    } else if (policy.reviewedReturnStaffRead || policy.filingPracticeEnabled) {
      const clientGrantId = await readCurrentReviewedReturnClientGrantInTransaction(transaction, caseId, ownerId);
      if (clientGrantId) {
        const events = await findCurrentPostSendNoticeEvents(transaction, caseId, policy);
        const clientGrant = reviewedReturnClientGrantPredicate(caseId, ownerId, clientGrantId);
        if (policy.reviewedReturnStaffRead && events?.approval_id) scopes.set('review-ready', {
          sourceId: reviewReadySourceId(events.approval_id, ownerId), predicate: sql<boolean>`${clientGrant}
            AND (${policy.reviewedReturnStaffRead(caseId, binding.userId, membership.revision)})
            AND (${currentReviewSubmission(caseId, submissionId, clientGrantId, events.approval_id)})`,
        });
        if (policy.filingPracticeEnabled && events?.federal_id) scopes.set('filing-update', {
          sourceId: events.federal_id, predicate: sql<boolean>`${clientGrant}
            AND ${filingHistoryStaffGrantPredicate(caseId, binding.userId, membership.revision, membership.role)}
            AND (${currentFederalAcceptance(caseId, clientGrantId)})`,
        });
      }
    }
    const noticeIssues = await currentIssues(transaction, caseId, ownerId, scopes);
    // The Case lock keeps assignment, Send and event history stable. The
    // native completion confirms qualifications and rechecks any displayed
    // notice's independently expiring domain authority against the same row.
    completion = sql<boolean>`${and(preparationFactEligibilityPredicate(enrollment), ...noticeIssues.map(({ kind, status }) => sql<boolean>`EXISTS (
      SELECT 1 FROM ${mailDelivery} WHERE ${mailDelivery.taxFilingCaseId} = ${caseId} AND ${mailDelivery.requesterUserId} = ${ownerId}
        AND ${currentRecipient(caseId, ownerId)} AND (${deliveryScope(kind, scopes.get(kind)!)}) AND ${deliveryStatus} = ${status})`))}`;
    return { viewer: { userId: binding.userId, sessionId: binding.sessionId }, taxFilingCaseId: caseId, submissionId, noticeIssues };
  });
}
