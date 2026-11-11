import type {
  IdentityApprovalContext, IdentityCollectionPolicy, IdentityCurrentSubmission,
  IdentityEvidenceVersion, IdentityPolicyDecision, IdentityPolicyReason,
  IdentityReviewDecision, IdentityScope, IdentitySubmission, IdentityUploadContext, IdentityUploadIntent,
} from './contracts';

const allow = Object.freeze({ allowed: true } as const);
const deny = (reason: IdentityPolicyReason) => ({ allowed: false, reason } as const);
const positiveRevision = (value: number) => Number.isSafeInteger(value) && value > 0 && value < 2147483647;
const currentRevision = (value: number) => value === 0 || positiveRevision(value);

export function sameIdentityScope(left: IdentityScope, right: IdentityScope): boolean {
  return left.purpose === 'document_collection' && right.purpose === 'document_collection'
    && Boolean(left.taxFilingCaseId) && Boolean(left.taxpayerSubjectId)
    && left.taxFilingCaseId === right.taxFilingCaseId && left.taxpayerSubjectId === right.taxpayerSubjectId
    && left.taxYear === right.taxYear && Number.isInteger(left.taxYear)
    && left.taxYear >= 1900 && left.taxYear <= 9999;
}

/** This gate applies before collecting name/DOB as well as before any ID upload.
 * A quarantine location does not make an inactive policy safe to collect under. */
export function collectionDecision(policy: IdentityCollectionPolicy): IdentityPolicyDecision {
  return policy.policyVersion?.trim() && policy.custodyActive && policy.retentionActive && policy.fileSafetyActive
    ? allow : deny('COLLECTION_UNAVAILABLE');
}

export function inputRevisionDecision(input: Readonly<{
  policy: IdentityCollectionPolicy;
  currentSession: boolean;
  canManageSubject: boolean;
  currentInputRevision: number;
  nextInputRevision: number;
  hasApprovedHistory: boolean;
  /** A server-authorized correction request, never a browser flag. */
  correctionRequested: boolean;
}>): IdentityPolicyDecision {
  const gate = collectionDecision(input.policy);
  if (!gate.allowed) return gate;
  if (!input.currentSession || !input.canManageSubject) return deny('ACCESS_DENIED');
  if (!currentRevision(input.currentInputRevision) || !positiveRevision(input.nextInputRevision)
    || input.nextInputRevision !== input.currentInputRevision + 1) return deny('INVALID_REVISION');
  if (input.hasApprovedHistory && !input.correctionRequested) return deny('CORRECTION_REQUEST_REQUIRED');
  return allow;
}

function currentSubmissionDecision(context: IdentityCurrentSubmission): IdentityPolicyDecision {
  if (!sameIdentityScope(context.scope, context.submission)) return deny('SCOPE_CHANGED');
  if (!positiveRevision(context.currentInputRevision)
    || context.submission.inputRevision !== context.currentInputRevision) return deny('INPUT_CHANGED');
  if (!positiveRevision(context.currentSubmissionRevision)
    || context.submission.submissionRevision !== context.currentSubmissionRevision) return deny('SUBMISSION_CHANGED');
  return allow;
}

function evidenceDecision(
  scope: IdentityScope, inputRevision: number, evidence: IdentityEvidenceVersion | null,
  policy: IdentityCollectionPolicy, evidenceVersionId: string,
): IdentityPolicyDecision {
  if (!evidence || !sameIdentityScope(scope, evidence) || evidence.inputRevision !== inputRevision
    || evidence.id !== evidenceVersionId
    || !positiveRevision(evidence.revision) || !evidence.artifactId || !evidence.artifactVersion
    || evidence.custodyState !== 'active' || evidence.retentionState !== 'active'
    || evidence.safetyState !== 'safe') return deny('EVIDENCE_UNAVAILABLE');
  if (evidence.policyVersion !== policy.policyVersion) return deny('POLICY_CHANGED');
  return allow;
}

function decisionMatches(submission: IdentitySubmission, decision: IdentityReviewDecision): boolean {
  return sameIdentityScope(submission, decision) && decision.submissionId === submission.id
    && decision.inputRevision === submission.inputRevision && decision.submissionRevision === submission.submissionRevision;
}

/** Consumes a retained accepted decision, not current reviewer privileges. Grant
 * revocation does not rewrite history; a case hold/currentness change blocks use. */
export function documentCollectionDecision(input: IdentityApprovalContext): IdentityPolicyDecision {
  const gate = collectionDecision(input.policy);
  if (!gate.allowed) return gate;
  if (input.hasIdentityHold) return deny('IDENTITY_HOLD');
  const current = currentSubmissionDecision(input);
  if (!current.allowed) return current;
  if (!input.decision || !decisionMatches(input.submission, input.decision) || input.decision.outcome !== 'approved'
    || input.decision.attestation?.governmentPhotoIdCurrent !== true
    || input.decision.attestation.nameAndDateOfBirthMatch !== true) return deny('IDENTITY_APPROVAL_REQUIRED');
  if (input.submission.policyVersion !== input.policy.policyVersion) return deny('POLICY_CHANGED');
  return evidenceDecision(input.scope, input.currentInputRevision, input.evidence, input.policy, input.submission.evidenceVersionId);
}

export function uploadStartDecision(context: IdentityUploadContext, purposeOfUpload: IdentityUploadIntent['purposeOfUpload']): IdentityPolicyDecision {
  const gate = collectionDecision(context.policy);
  if (!gate.allowed) return gate;
  if (!context.currentSession || !context.canUpload || !context.actorUserId) return deny('ACCESS_DENIED');
  if (!sameIdentityScope(context.scope, context.scope)) return deny('SCOPE_CHANGED');
  if (!positiveRevision(context.currentInputRevision) || !currentRevision(context.currentSubmissionRevision)) return deny('INVALID_REVISION');
  if (purposeOfUpload === 'identity_evidence') return allow;
  if (purposeOfUpload !== 'tax_document' || !context.approval) return deny('IDENTITY_APPROVAL_REQUIRED');
  if (!sameIdentityScope(context.scope, context.approval.scope)
    || context.currentInputRevision !== context.approval.currentInputRevision
    || context.currentSubmissionRevision !== context.approval.currentSubmissionRevision) return deny('UPLOAD_BINDING_CHANGED');
  return documentCollectionDecision({ ...context.approval, policy: context.policy });
}

/** Complete rechecks the stored server intent after waits. A browser completion
 * cannot relabel evidence as tax documents or mark bytes safe/approved. */
export function uploadCompletionDecision(context: IdentityUploadContext, intent: IdentityUploadIntent): IdentityPolicyDecision {
  if (!sameIdentityScope(context.scope, intent) || intent.uploaderUserId !== context.actorUserId
    || intent.inputRevision !== context.currentInputRevision || intent.submissionRevision !== context.currentSubmissionRevision) return deny('UPLOAD_BINDING_CHANGED');
  if (intent.policyVersion !== context.policy.policyVersion) return deny('POLICY_CHANGED');
  return uploadStartDecision(context, intent.purposeOfUpload);
}
