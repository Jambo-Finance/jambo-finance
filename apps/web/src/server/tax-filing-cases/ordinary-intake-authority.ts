import 'server-only';

import { and, eq, gt, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { user } from '../../database/authentication';
import { workspaceMembership as membership } from '../../database/staff-workspace';
import { taxFilingCaseDocumentVersion as document, taxFilingCaseDocumentCurrent as currentDocument,
  taxFilingCaseDocumentProcessingAttempt as attempt, taxFilingCaseDocumentProcessingResult as result } from '../../database/tax-filing-case-document-safety';
import { taxFilingCaseGuidedIntake as guided, taxFilingCaseGuidedIntakeHandoff as submission } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntake as intake } from '../../database/tax-filing-case-intake';
import { taxFilingCaseIntakeSubmissionVersions as versions, taxFilingCaseIntakePageRequest as request,
  taxFilingCaseIntakePageResponse as response, taxFilingCaseIntakeReviewGrant as reviewGrant } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCaseIntakeRuleVersion as rule, taxFilingCaseIntakeRuleSelection as selection } from '../../database/tax-filing-case-intake-versions';
import { ordinaryIntakeReleaseApproval as approval, ordinaryIntakeCaseAuthority as authority,
  ordinaryIntakeStaffHandoff as handoff } from '../../database/tax-filing-case-ordinary-intake-authority';
import { preparationCase, preparationFactReviewGrant as formGrant, preparationPickup as pickup } from '../../database/tax-filing-case-preparation';
import { taxFilingCase, taxFilingCaseClientAccess as clientAccess } from '../../database/tax-filing-cases';
import { canonicalGuidedJson, documentSafetyPolicySha256 } from './document-model';
import type { OrdinaryIntakeReleaseEvidenceReader } from './ordinary-intake-review-runtime';
import { currentSeniorPreparationQualification } from './preparation-pickup';
import { changed, type TaxFilingCaseTransaction as Tx } from './transactions';

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.number().int().min(1).max(2_147_483_647);
const userId = z.string().min(1).max(256).refine(value => value.trim() === value && value.isWellFormed() && !/\p{Cc}/u.test(value));
const reference = { id: uuid, revision };
const receipt = z.strictObject({ ...reference, role: z.enum(['primary', 'spouse']), userId });
const acceptance = { ...reference, policyVersion: z.string().min(1).max(128), contentSha256: sha256,
  receipts: z.array(receipt).min(1).max(2) };
const identity = { taxpayerUserId: userId, taxpayerSubjectId: uuid, inputRevision: revision, decisionId: uuid,
  evidenceVersionId: uuid, useAuthorization: z.strictObject(reference), usePolicyVersion: z.string().min(1).max(128) };
const evidenceShape = z.strictObject({
  engagement: z.strictObject({ ...acceptance, kind: z.literal('engagement') }),
  consent: z.strictObject({ ...acceptance, kind: z.literal('consent') }),
  primary: z.strictObject({ ...identity, role: z.literal('primary'), representedPerson: z.null() }),
  spouse: z.strictObject({ ...identity, role: z.literal('spouse'),
    representedPerson: z.strictObject({ id: uuid, bindingSha256: sha256 }) }),
});

function currentApproval(approvalId: string) {
  return and(eq(approval.id, approvalId), lte(approval.startsAt, sql`clock_timestamp()`),
    gt(approval.expiresAt, sql`clock_timestamp()`), isNull(approval.revokedAt));
}

function currentCaseAuthority() {
  return and(lte(authority.startsAt, sql`clock_timestamp()`), gt(authority.expiresAt, sql`clock_timestamp()`),
    isNull(authority.revokedAt));
}

const approvalColumns = { id: approval.id, revision: approval.revision, profile: approval.profile,
  profileSha256: approval.profileSha256, scopeKey: approval.scopeKey, primaryApproverId: approval.primaryApproverId,
  backupApproverId: approval.backupApproverId, operationsUserId: approval.operationsUserId };

export async function readCurrentOrdinaryIntakeApproval(transaction: Tx, approvalId: string) {
  const [row] = await transaction.select(approvalColumns).from(approval).where(currentApproval(approvalId));
  return row ?? null;
}

function approvedAuthority(approvalId: string, approvalRevision: number, caseId: string, scopeSha256: string) {
  return and(currentApproval(approvalId), eq(approval.revision, approvalRevision), currentCaseAuthority(),
    eq(authority.taxFilingCaseId, caseId), eq(authority.scopeSha256, scopeSha256));
}

const primaryAccount = alias(user, 'intake_authority_primary');
const spouseAccount = alias(user, 'intake_authority_spouse');

function verifiedTaxpayerAccounts(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${user} AS ${primaryAccount} JOIN ${user} AS ${spouseAccount}
    ON ${spouseAccount.id} = (${authority.evidence}->'spouse'->>'taxpayerUserId')
    WHERE ${primaryAccount.id} = (${authority.evidence}->'primary'->>'taxpayerUserId')
      AND ${primaryAccount.id} <> ${spouseAccount.id}
      AND ${primaryAccount.emailVerified} AND ${spouseAccount.emailVerified})`;
}

/** The approved evidence lives on the database connection. Only the separate
 * evidence owners can insert it or withdraw it under the Case lock. The record
 * contains references to their retained receipts and decisions, no private files. */
export const readOrdinaryIntakeReleaseEvidence: OrdinaryIntakeReleaseEvidenceReader = async (transaction, scope, expected) => {
  const { profile, profileSha256 } = expected;
  const admitted = and(approvedAuthority(profile.approvalId, profile.approvalRevision, scope.taxFilingCaseId, scope.scopeSha256),
    eq(approval.profileSha256, profileSha256), verifiedTaxpayerAccounts());
  const [row] = await transaction.select({ id: authority.id, evidence: authority.evidence }).from(authority)
    .innerJoin(approval, eq(approval.id, authority.approvalId)).where(admitted);
  if (!row) return null;
  const evidence = evidenceShape.safeParse(row.evidence);
  if (!evidence.success) return null;
  const { scopeSha256 } = scope;
  const proof = sql<boolean>`EXISTS (SELECT 1 FROM ${authority} JOIN ${approval} ON ${approval.id} = ${authority.approvalId}
    WHERE ${admitted} AND ${authority.id} = ${row.id} AND ${authority.evidence} = ${canonicalGuidedJson(evidence.data)}::jsonb)`;
  return { release: { scopeSha256, profileSha256, proof },
    engagement: { ...evidence.data.engagement, scopeSha256, proof }, consent: { ...evidence.data.consent, scopeSha256, proof },
    primary: { ...evidence.data.primary, scopeSha256, proof }, spouse: { ...evidence.data.spouse, scopeSha256, proof } };
};

const releasedCase = alias(taxFilingCase, 'ordinary_released_case');
const newerAttempt = alias(attempt, 'ordinary_newer_attempt');
const releasedPreparation = alias(preparationCase, 'ordinary_released_preparation');
const releasedSubmission = alias(submission, 'ordinary_released_submission');

function currentCheckedSubmission(files = sql`${releasedSubmission.snapshot}->'files'`): SQL<boolean> {
  return sql<boolean>`CASE WHEN jsonb_typeof(${files}) = 'array' THEN jsonb_array_length(${files}) BETWEEN 1 AND 2
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${files}) AS selected(file)
      WHERE NOT EXISTS (SELECT 1 FROM ${document}
        JOIN ${currentDocument} ON ${currentDocument.taxFilingCaseId} = ${document.taxFilingCaseId}
          AND ${currentDocument.documentId} = ${document.documentId} AND ${currentDocument.versionId} = ${document.id}
        JOIN ${attempt} ON ${attempt.versionId} = ${document.id}
        JOIN ${result} ON ${result.attemptId} = ${attempt.id}
        WHERE ${document.taxFilingCaseId} = ${releasedSubmission.taxFilingCaseId} AND ${document.id}::text = selected.file->>'versionId'
          AND ${document.receipt} = selected.file->'receipt' AND ${document.contentType} = selected.file->>'contentType'
          AND ${document.sourceMetadata}->'document' = selected.file
          AND ${document.sha256} = selected.file->'receipt'->>'sha256' AND ${document.policySha256} = ${documentSafetyPolicySha256}
          AND ${result.sourceSha256} = ${document.sha256} AND ${result.sourceBindingSha256} = ${document.sourceBindingSha256}
          AND ${result.policySha256} = ${document.policySha256} AND ${result.outcome} = 'safe'
          AND ${result.checkedAt} <= clock_timestamp() AND ${result.validUntil} > clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM ${attempt} AS ${newerAttempt} WHERE ${newerAttempt.versionId} = ${document.id}
            AND ${newerAttempt.attemptNumber} > ${attempt.attemptNumber}))) ELSE false END`;
}

function currentApprovedRule(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${rule} WHERE ${rule.id} = ${versions.ruleSetVersionId}
    AND ${rule.id}::text = ${approval.profile}->>'ruleSetVersionId' AND ${rule.reviewStatus} = 'approved'
    AND jsonb_build_object('id',${rule.id},'key',${rule.key},'version',${rule.version},'taxYear',${rule.taxYear},
      'questionnaireVersion',${rule.questionnaireVersion},'checklistVersion',${rule.checklistVersion},'states',${rule.states},
      'filingStatuses',${rule.filingStatuses},'definition',${rule.definition},'reviewStatus',${rule.reviewStatus},
      'reviewReference',${rule.reviewReference}) = ${versions.versionSnapshot}->'ruleSetVersion')`;
}

/** A correlated query for the bounded queue or the exact Case after locking.
 * An old Send, a changed scope or withdrawn authority cannot admit pickup. */
export function ordinaryPreparationCaseAuthority(approvalId: string, caseId: string | SQL<unknown>, submissionId?: SQL<unknown>): SQL<boolean> {
  return currentHandoff(approvalId, caseId, submissionId, currentCheckedSubmission());
}

function currentHandoff(approvalId: string, caseId: string | SQL<unknown>, submissionId: SQL<unknown> | undefined,
  packageProof: SQL<boolean>): SQL<boolean> {
  const exactSubmission = submissionId ? sql`AND ${handoff.submissionId} = ${submissionId}` : sql``;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${handoff}
    JOIN ${taxFilingCase} AS ${releasedCase} ON ${releasedCase.id} = ${handoff.taxFilingCaseId}
    JOIN ${authority} ON ${authority.id} = ${handoff.caseAuthorityId} AND ${authority.taxFilingCaseId} = ${handoff.taxFilingCaseId}
    JOIN ${approval} ON ${approval.id} = ${authority.approvalId} AND ${approval.revision} = ${authority.approvalRevision}
    JOIN ${preparationCase} AS ${releasedPreparation} ON ${releasedPreparation.caseId} = ${handoff.taxFilingCaseId}
    JOIN ${submission} AS ${releasedSubmission} ON ${releasedSubmission.id} = ${handoff.submissionId}
      AND ${releasedSubmission.taxFilingCaseId} = ${handoff.taxFilingCaseId}
    JOIN ${versions} ON ${versions.handoffId} = ${releasedSubmission.id} AND ${versions.taxFilingCaseId} = ${releasedSubmission.taxFilingCaseId}
    JOIN ${clientAccess} ON ${clientAccess.taxFilingCaseId} = ${handoff.taxFilingCaseId}
      AND ${clientAccess.userId} = ${releasedCase.createdByUserId}
    WHERE ${handoff.taxFilingCaseId} = ${caseId} ${exactSubmission} AND ${currentApproval(approvalId)} AND ${currentCaseAuthority()}
      AND ${releasedCase.taxYear} = 2026 AND ${releasedCase.serviceCode} = 'individual_return'
      AND ${releasedPreparation.scopeKey} = ${approval.scopeKey} AND ${releasedPreparation.reviewMode} = 'delegated'
      AND ${releasedPreparation.consentCurrent} AND ${releasedPreparation.readinessCurrent}
      AND ${releasedSubmission.actorUserId} = ${releasedCase.createdByUserId}
      AND ${releasedSubmission.actorUserId} = (${authority.evidence}->'primary'->>'taxpayerUserId') AND ${verifiedTaxpayerAccounts()}
      AND ${clientAccess.revokedAt} IS NULL
      AND ${clientAccess.revision}::text = (${releasedSubmission.snapshot}->'ordinaryAuthority'->>'clientAccessRevision')
      AND ${releasedSubmission.snapshot}->'ordinaryAuthority'->'staffHandoff' = 'true'::jsonb
      AND ${handoff.authoritySha256} = (${releasedSubmission.snapshot}->'ordinaryAuthority'->>'sha256')
      AND ${versions.taxSlayerMappingVersionId} IS NULL AND ${currentApprovedRule()} AND ${packageProof})`;
}

type ReplacementPhase = 'requested' | 'uploaded' | 'sent';
type ReplacementScope = Readonly<{ taxFilingCaseId: string; submissionId: string; sourceId: string; documentVersionId: string }>;
const original = alias(document, 'original_w2');
const replacement = alias(document, 'replacement_w2');
const sent = alias(response, 'replacement_send');
const child = alias(submission, 'replacement_submission');
const childVersions = alias(versions, 'replacement_versions');
const laterSelection = alias(selection, 'later_intake_selection');
const primaryW2 = sql`'{"kind":"w2","owner":"primary","uploadedBy":"primary","formNumber":1,"part":"whole"}'::jsonb`;

// The original authority covers the two people and these answers. A file
// change cannot carry it to a different marriage, employer or questionnaire.
function sameJointIntake(): SQL<boolean> {
  const adults = sql`jsonb_build_array(
    jsonb_build_object('role','primary','userId',${releasedSubmission.actorUserId}),
    jsonb_build_object('role','spouse','userId',${authority.evidence}->'spouse'->>'taxpayerUserId'))`;
  return sql<boolean>`${intake.revision} = ${releasedSubmission.revision}
    AND ${intake.filingStatus} = 'marriedFilingJointly' AND ${intake.residenceState} = 'TX'
    AND ${releasedSubmission.snapshot}->'answers' = jsonb_build_object('filingStatus',${intake.filingStatus},
      'residenceState',${intake.residenceState},'dependentCount',${intake.dependentCount},'guided',${guided.guidedAnswers})
    AND ${versions.versionSnapshot}->'intake'->'answers' = ${releasedSubmission.snapshot}->'answers'
    AND ${releasedSubmission.snapshot}->'versionSelection'->>'id' = ${versions.ruleSelectionId}::text
    AND ${guided.guidedAnswers}->'employers' @> jsonb_build_array(jsonb_build_object('id',${request.sourceId}))
    AND ${guided.guidedAnswers}->'joint'->>'spouseId' = ${authority.evidence}->'spouse'->'representedPerson'->>'id'
    AND ${authority.evidence}->'primary'->>'taxpayerSubjectId' <> ${authority.evidence}->'spouse'->>'taxpayerSubjectId'
    AND ${authority.evidence}->'primary'->>'decisionId' <> ${authority.evidence}->'spouse'->>'decisionId'
    AND ${authority.evidence}->'primary'->>'evidenceVersionId' <> ${authority.evidence}->'spouse'->>'evidenceVersionId'
    AND ${authority.evidence}->'engagement'->'receipts' @> ${adults}
    AND ${authority.evidence}->'consent'->'receipts' @> ${adults}`;
}

/** Resolve the original approved owner for a single local correction. The
 * original may cease to be current during upload. Each operation separately
 * checks the currently selected file and its own phase under the Case lock. */
function originalJointFile(scope: ReplacementScope) {
  const file = sql`${original.sourceMetadata}->'document'`;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${document} AS ${original}
    WHERE ${original.taxFilingCaseId} = ${handoff.taxFilingCaseId} AND ${original.id} = ${scope.documentVersionId}
      AND ${original.uploaderUserId} = ${releasedSubmission.actorUserId}
      AND ${releasedSubmission.snapshot}->'answers'->>'filingStatus' = 'marriedFilingJointly'
      AND ${releasedSubmission.snapshot}->'answers'->>'residenceState' = 'TX'
      AND ${releasedSubmission.snapshot}->'files' = jsonb_build_array(${file})
      AND ${file} @> ${primaryW2} AND ${file}->>'versionId' = ${original.id}::text
      AND ${file}->'source' = jsonb_build_object('type','employer','id',${scope.sourceId}::uuid,'record','w2'))`;
}

export function originalJointAuthority(approvalId: string, scope: ReplacementScope) {
  return currentHandoff(approvalId, scope.taxFilingCaseId, sql`${scope.submissionId}`,
    sql<boolean>`(${originalJointFile(scope)} AND ${currentCheckedSubmission()})`);
}

export async function readJointReplacementOwner(transaction: Tx, approvalId: string, scope: ReplacementScope) {
  const [owner] = await transaction.select({ clientUserId: clientAccess.userId, clientAccessRevision: clientAccess.revision })
    .from(clientAccess).innerJoin(taxFilingCase, eq(taxFilingCase.id, clientAccess.taxFilingCaseId))
    .where(and(eq(clientAccess.taxFilingCaseId, scope.taxFilingCaseId), eq(clientAccess.userId, taxFilingCase.createdByUserId),
      isNull(clientAccess.revokedAt), currentHandoff(approvalId, scope.taxFilingCaseId, sql`${scope.submissionId}`, originalJointFile(scope))));
  return owner;
}

function currentRequester(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${pickup}
    JOIN ${membership} ON ${membership.userId} = ${pickup.workerId}
      AND ${membership.revision} = ${pickup.workerRevision}
    JOIN ${formGrant} ON ${formGrant.id} = ${request.grantId} AND ${formGrant.caseId} = ${pickup.caseId}
      AND ${formGrant.reviewerUserId} = ${pickup.workerId} AND ${formGrant.membershipRevision} = ${pickup.workerRevision}
    JOIN ${reviewGrant} ON ${reviewGrant.taxFilingCaseId} = ${pickup.caseId}
      AND ${reviewGrant.reviewerUserId} = ${pickup.workerId} AND ${reviewGrant.membershipRevision} = ${pickup.workerRevision}
    WHERE ${pickup.id} = ${request.assignmentId} AND ${pickup.caseId} = ${request.taxFilingCaseId}
      AND ${pickup.workerId} = ${request.requestingUserId} AND ${pickup.workerRevision} = ${request.membershipRevision}
      AND ${pickup.state} = 'assigned' AND ${pickup.endedAt} IS NULL
      AND ${membership.role} = 'staff' AND ${membership.state} = 'active'
      AND ${currentSeniorPreparationQualification(sql`${pickup.workerId}`, sql`${pickup.workerRevision}`, sql`${releasedPreparation.scopeKey}`)}
      AND ${formGrant.person} = 'primary' AND ${formGrant.sourceId} = ${request.sourceId} AND ${formGrant.formNumber} = 1
      AND ${formGrant.canRequestReplacement} AND ${formGrant.revokedAt} IS NULL
      AND ${formGrant.grantedAt} <= ${request.requestedAt} AND ${formGrant.expiresAt} > clock_timestamp()
      AND ${reviewGrant.grantedAt} <= ${request.requestedAt} AND ${reviewGrant.revokedAt} IS NULL)`;
}

// The upload may still be waiting for the scanner. Only an explicit Send
// can bind the checked version and its new approved selection to Staff.
function sentReplacement(childId?: string | SQL<unknown>): SQL<boolean> {
  const files = sql`${child.snapshot}->'files'`;
  const marker = sql`${child.snapshot}->'ordinaryAuthority'`;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${response} AS ${sent}
    JOIN ${submission} AS ${child} ON ${child.id} = ${sent.handoffId} AND ${child.taxFilingCaseId} = ${sent.taxFilingCaseId}
    JOIN ${versions} AS ${childVersions} ON ${childVersions.handoffId} = ${child.id}
      AND ${childVersions.taxFilingCaseId} = ${child.taxFilingCaseId}
    JOIN ${selection} ON ${selection.id} = ${childVersions.ruleSelectionId} AND ${selection.taxFilingCaseId} = ${child.taxFilingCaseId}
    WHERE ${sent.replacementRequestId} = ${request.id} AND ${sent.taxFilingCaseId} = ${request.taxFilingCaseId}
      AND ${sent.kind} = 'send' AND ${sent.replacementVersionId} = ${replacement.id}
      AND ${sent.actorUserId} = ${request.clientUserId} AND ${sent.commandId} = ${child.requestId}
      AND ${child.actorUserId} = ${sent.actorUserId} AND ${child.actorSessionId} = ${sent.actorSessionId}
      AND ${child.id} <> ${releasedSubmission.id} ${childId === undefined ? sql`` : sql`AND ${child.id} = ${childId}`}
      AND ${child.revision} = ${releasedSubmission.revision} AND ${child.snapshot}->'answers' = ${releasedSubmission.snapshot}->'answers'
      AND ${child.snapshot}->>'taxFilingCaseId' = ${child.taxFilingCaseId}::text AND ${child.snapshot}->'revision' = to_jsonb(${child.revision})
      AND ${child.snapshot}->>'checklistVersion' = 'guided-office-v3' AND ${child.snapshot}->>'reviewToken' = ${child.reviewToken}
      AND ${marker}->'staffHandoff' = 'true'::jsonb AND ${marker}->'clientAccessRevision' = to_jsonb(${clientAccess.revision})
      AND ${marker}->>'sha256' ~ '^[a-f0-9]{64}$' AND ${marker}->>'sha256' <> ${handoff.authoritySha256}
      AND ${selection.previousSelectionId} = ${versions.ruleSelectionId} AND ${selection.answerRevision} = ${child.revision}
      AND NOT EXISTS (SELECT 1 FROM ${selection} AS ${laterSelection}
        WHERE ${laterSelection.taxFilingCaseId} = ${child.taxFilingCaseId} AND ${laterSelection.sequence} > ${selection.sequence})
      AND ${selection.actorUserId} = ${child.actorUserId} AND ${selection.snapshot} = ${childVersions.versionSnapshot}
      AND ${selection.ruleSetVersionId} = ${versions.ruleSetVersionId} AND ${selection.taxSlayerMappingVersionId} IS NULL
      AND ${childVersions.ruleSetVersionId} = ${versions.ruleSetVersionId} AND ${childVersions.taxSlayerMappingVersionId} IS NULL
      AND ${child.snapshot}->'versionSelection'->>'id' = ${selection.id}::text
      AND ${selection.snapshot}->'ruleSetVersion' = ${versions.versionSnapshot}->'ruleSetVersion'
      AND ${selection.snapshot}->'intake'->'answers' = ${child.snapshot}->'answers'
      AND ${selection.snapshot}->'intake'->'documentReceipts' = ${guided.documentReceipts}
      AND ${files} = jsonb_build_array(${replacement.sourceMetadata}->'document') AND ${currentCheckedSubmission(files)})`;
}

function replacementFiles(phase: ReplacementPhase, childId?: string | SQL<unknown>): SQL<boolean> {
  const retained = sql`${versions.versionSnapshot}->'intake'->'documentReceipts'`;
  if (phase === 'requested') return sql<boolean>`${currentCheckedSubmission()} AND ${guided.documentReceipts} = ${retained}
    AND NOT EXISTS (SELECT 1 FROM ${response} WHERE ${response.replacementRequestId} = ${request.id})`;
  const stage = phase === 'sent' ? sentReplacement(childId)
    : sql`NOT EXISTS (SELECT 1 FROM ${response} AS ${sent}
        WHERE ${sent.replacementRequestId} = ${request.id} AND ${sent.kind} = 'send')`;
  const file = sql`${replacement.sourceMetadata}->'document'`;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${response}
    JOIN ${document} AS ${replacement} ON ${replacement.id} = ${response.replacementVersionId}
      AND ${replacement.taxFilingCaseId} = ${response.taxFilingCaseId}
    JOIN ${currentDocument} ON ${currentDocument.taxFilingCaseId} = ${replacement.taxFilingCaseId}
      AND ${currentDocument.documentId} = ${replacement.documentId} AND ${currentDocument.versionId} = ${replacement.id}
    WHERE ${response.replacementRequestId} = ${request.id} AND ${response.taxFilingCaseId} = ${request.taxFilingCaseId}
      AND ${response.kind} = 'upload' AND ${response.actorUserId} = ${request.clientUserId}
      AND ${replacement.uploadRequestId} = ${response.commandId} AND ${replacement.uploaderUserId} = ${request.clientUserId}
      AND ${replacement.documentId} = ${original.documentId} AND ${replacement.id} <> ${original.id}
      AND ${replacement.sourceMetadata}->>'replacesVersionId' = ${original.id}::text
      AND ${replacement.policySha256} = ${documentSafetyPolicySha256} AND ${file}->'receipt' = ${replacement.receipt}
      AND ${file}->>'versionId' = ${replacement.id}::text AND ${file}->'source' = ${original.sourceMetadata}->'document'->'source'
      AND ${file} @> ${primaryW2} AND ${guided.documentReceipts} = (${retained} || jsonb_build_array(${file}))
      AND ${stage})`;
}

/** Exact joint correction only. The ordinary queue never substitutes a later
 * document for the original receipt. Each phase rechecks the parent authority. */
export function ordinaryReplacementAuthority(approvalId: string, scope: ReplacementScope, phase: ReplacementPhase,
  requestId?: string, childId?: string | SQL<unknown>): SQL<boolean> {
  if (!['requested', 'uploaded', 'sent'].includes(phase) || childId !== undefined && phase !== 'sent') return sql<boolean>`false`;
  const file = sql`${original.sourceMetadata}->'document'`;
  const proof = sql<boolean>`EXISTS (SELECT 1 FROM ${request}
    JOIN ${document} AS ${original} ON ${original.taxFilingCaseId} = ${request.taxFilingCaseId}
      AND ${original.id} = ${request.predecessorVersionId} AND ${original.documentId} = ${request.documentId}
    JOIN ${intake} ON ${intake.taxFilingCaseId} = ${request.taxFilingCaseId}
    JOIN ${guided} ON ${guided.taxFilingCaseId} = ${request.taxFilingCaseId}
    WHERE ${request.taxFilingCaseId} = ${handoff.taxFilingCaseId} AND ${request.submissionId} = ${handoff.submissionId}
      ${requestId === undefined ? sql`` : sql`AND ${request.id} = ${requestId}`}
      AND ${request.clientUserId} = ${releasedSubmission.actorUserId} AND ${request.requestingUserId} <> ${request.clientUserId}
      AND ${request.person} = 'primary' AND ${request.formNumber} = 1 AND ${request.part} = 'whole'
      AND ${request.interruptedWorkflowState} = 'PREP_IN_PROGRESS' AND ${request.requestedAt} <= clock_timestamp()
      AND ${releasedCase.workflowState} = ${phase === 'sent' ? 'PREP_IN_PROGRESS' : 'CLIENT_ACTION_REQUIRED'}
      AND ${request.sourceId} = ${scope.sourceId} AND ${original.id} = ${scope.documentVersionId}
      AND ${original.uploaderUserId} = ${request.clientUserId} AND ${original.receipt} = ${file}->'receipt'
      AND ${file} @> ${primaryW2} AND ${file}->>'versionId' = ${original.id}::text
      AND ${file}->'source' = jsonb_build_object('type','employer','id',${request.sourceId},'record','w2')
      AND ${releasedSubmission.snapshot}->'files' = jsonb_build_array(${file})
      AND ${sameJointIntake()} AND ${currentRequester()} AND ${replacementFiles(phase, childId)})`;
  return currentHandoff(approvalId, scope.taxFilingCaseId, sql`${scope.submissionId}`, proof);
}

/** The Client command already holds the Case lock. Append the exact handoff
 * and make it available for Staff review on the same transaction as Send. */
export async function publishOrdinaryStaffHandoff(transaction: Tx, selection: Readonly<{
  caseId: string; submissionId: string; approvalId: string; approvalRevision: number; scopeSha256: string; authoritySha256: string;
}>): Promise<SQL<boolean>> {
  const { caseId, submissionId, approvalId, approvalRevision, scopeSha256, authoritySha256 } = selection;
  const [current] = await transaction.select({ ...approvalColumns, caseAuthorityId: authority.id }).from(authority)
    .innerJoin(approval, eq(approval.id, authority.approvalId))
    .where(approvedAuthority(approvalId, approvalRevision, caseId, scopeSha256));
  if (!current) changed('INTAKE_CHANGED');
  const inserted = await transaction.execute(sql`INSERT INTO ${handoff} (tax_filing_case_id, submission_id, case_authority_id, authority_sha256)
    SELECT ${submission.taxFilingCaseId}, ${submission.id}, ${current.caseAuthorityId}, ${authoritySha256}
    FROM ${submission} WHERE ${submission.id} = ${submissionId} AND ${submission.taxFilingCaseId} = ${caseId}
      AND ${submission.snapshot}->'ordinaryAuthority'->'staffHandoff' = 'true'::jsonb
      AND ${submission.snapshot}->'ordinaryAuthority'->>'sha256' = ${authoritySha256}
    ON CONFLICT DO NOTHING RETURNING tax_filing_case_id`);
  if (inserted.rows.length !== 1) changed('INTAKE_CHANGED');
  const prepared = await transaction.insert(preparationCase).values({ caseId, scopeKey: current.scopeKey,
    reviewMode: 'delegated', consentCurrent: true, readinessCurrent: true,
    primaryApproverId: current.primaryApproverId, backupApproverId: current.backupApproverId,
    operationsUserId: current.operationsUserId }).onConflictDoNothing().returning({ caseId: preparationCase.caseId });
  if (prepared.length !== 1) changed('INTAKE_CHANGED');
  const [advanced] = await transaction.update(taxFilingCase).set({ workflowState: 'READY_FOR_STAFF',
    revision: sql`${taxFilingCase.revision} + 1`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(taxFilingCase.id, caseId), eq(taxFilingCase.workflowState, 'DRAFT'), sql`${taxFilingCase.revision} < 2147483647`))
    .returning({ id: taxFilingCase.id });
  if (!advanced) changed('INTAKE_CHANGED');
  return ordinaryPreparationCaseAuthority(approvalId, caseId);
}
