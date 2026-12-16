import type {
  IdentityApprovalContext, IdentityCollectionPolicy, IdentityCurrentSubmission,
  IdentityEvidenceVersion, IdentityPolicyDecision, IdentityPolicyReason,
  IdentityReviewDecision, IdentityScope, IdentitySubmission, IdentityUploadContext, IdentityUploadIntent,
} from './contracts';
import type { OrdinaryIntakeEvidenceScope } from '../tax-filing-cases/ordinary-intake-review';
import type { OrdinaryIntakeReleaseEvidenceReader } from '../tax-filing-cases/ordinary-intake-review-runtime';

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

type JointIdentityReference = Omit<NonNullable<Awaited<ReturnType<OrdinaryIntakeReleaseEvidenceReader>>>['primary'],
  'proof' | 'scopeSha256' | 'authoritySha256'>;
type JointIdentitySource = Readonly<{
  account: Readonly<{ id: string; emailVerified: boolean }>;
  subject: Readonly<{ id: string; taxpayerUserId: string | null; currentInputRevision: number }>;
  approval: IdentityApprovalContext;
  use: (JointIdentityReference & Readonly<{
    purpose: 'intake_review_send'; scopeSha256: string; current: boolean; withdrawnAt: Date | null;
  }>) | null;
}>;
type CurrentSpouseLink = Readonly<{
  taxFilingCaseId: string; issuedByUserId: string; issuedClientAccessRevision: number;
  spousePersonId: string; personBindingHash: string; acceptedByUserId: string | null;
  current: boolean; revokedAt: Date | null;
}>;

/** Compare already-read server evidence only. Case computes the current scope from
 * the locked draft, including answers, revision, rule and spouse. This projection
 * cannot supply the database proof required to release Review or Send. */
export function jointIntakeIdentityReferences(scope: OrdinaryIntakeEvidenceScope, usePolicyVersion: string,
  link: CurrentSpouseLink | null, records: Readonly<Record<'primary' | 'spouse', JointIdentitySource | null>>) {
  const validAccount = (id: string | null): id is string => typeof id === 'string' && id.length > 0
    && id.length <= 256 && id.trim() === id && id.isWellFormed() && !/\p{Cc}/u.test(id);
  const validId = (value: string) => typeof value === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
  if (scope.taxYear !== 2026 || !validId(scope.taxFilingCaseId) || !validId(scope.spousePersonId)
    || !positiveRevision(scope.intakeRevision) || !positiveRevision(scope.clientAccessRevision)
    || !/^[a-f0-9]{64}$/.test(scope.scopeSha256) || !/^[a-f0-9]{64}$/.test(scope.spouseBindingSha256)
    || !validAccount(scope.actorUserId) || !usePolicyVersion?.trim() || !link || link.current !== true || link.revokedAt !== null
    || link.taxFilingCaseId !== scope.taxFilingCaseId || link.issuedByUserId !== scope.actorUserId
    || link.issuedClientAccessRevision !== scope.clientAccessRevision || link.spousePersonId !== scope.spousePersonId
    || link.personBindingHash !== scope.spouseBindingSha256 || !validAccount(link.acceptedByUserId)
    || link.acceptedByUserId === scope.actorUserId) return null;

  function read(role: 'primary' | 'spouse', userId: string): JointIdentityReference | null {
    const source = records[role];
    if (!source) return null;
    const { account, subject, approval, use } = source;
    if (!use || use.current !== true || use.withdrawnAt !== null || use.purpose !== 'intake_review_send'
      || use.scopeSha256 !== scope.scopeSha256 || use.role !== role || use.usePolicyVersion !== usePolicyVersion
      || !use.useAuthorization || !validId(use.useAuthorization.id) || !positiveRevision(use.useAuthorization.revision)
      || account.id !== userId || account.emailVerified !== true || subject.taxpayerUserId !== userId
      || use.taxpayerUserId !== userId || !validId(subject.id) || use.taxpayerSubjectId !== subject.id
      || approval.scope.taxFilingCaseId !== scope.taxFilingCaseId || approval.scope.taxYear !== scope.taxYear
      || approval.scope.taxpayerSubjectId !== subject.id || approval.currentInputRevision !== subject.currentInputRevision
      || use.inputRevision !== subject.currentInputRevision || approval.submission.submittedByUserId !== userId
      || approval.hasIdentityHold !== false || !documentCollectionDecision(approval).allowed
      || !validId(use.decisionId) || use.decisionId !== approval.decision?.id
      || !validId(use.evidenceVersionId) || use.evidenceVersionId !== approval.evidence?.id) return null;
    const person = use.representedPerson;
    if (role === 'primary' ? person !== null : person?.id !== scope.spousePersonId
      || person.bindingSha256 !== scope.spouseBindingSha256) return null;
    return { role, taxpayerUserId: userId, taxpayerSubjectId: subject.id, inputRevision: use.inputRevision,
      decisionId: use.decisionId, evidenceVersionId: use.evidenceVersionId, usePolicyVersion,
      useAuthorization: { id: use.useAuthorization.id, revision: use.useAuthorization.revision },
      representedPerson: person && { id: person.id, bindingSha256: person.bindingSha256 } };
  }
  const primary = read('primary', scope.actorUserId), spouse = read('spouse', link.acceptedByUserId);
  if (!primary || !spouse || primary.taxpayerSubjectId === spouse.taxpayerSubjectId || primary.decisionId === spouse.decisionId
    || primary.evidenceVersionId === spouse.evidenceVersionId || primary.useAuthorization.id === spouse.useAuthorization.id) return null;
  return { primary, spouse };
}

// Server-only references, never form fields. An ID review for collecting tax
// documents cannot by itself authorize reusing that review for a signing test.
export type PracticeAdultInputs = Readonly<{
  approval: IdentityApprovalContext;
  permit: Readonly<{
    id: string; revision: number; purpose: 'form-8879-practice'; current: boolean;
    taxFilingCaseId: string; taxYear: number; taxpayerSubjectId: string; taxpayerUserId: string;
    signerGrantId: string; inputRevision: number; evidenceVersionId: string; filingDetailsId: string;
    filingDetailsRevision: number;
  }> | null;
  filingDetails: Readonly<{
    id: string; revision: number; taxFilingCaseId: string; taxYear: number;
    taxpayerSubjectId: string; taxpayerUserId: string; inputRevision: number;
    streetAddressPresent: boolean; fullSsnPresent: boolean;
  }> | null;
}>;

export function practiceAdultInputDecision(expected: Readonly<{
  taxFilingCaseId: string; taxYear: number; taxpayerSubjectId: string;
  taxpayerUserId: string; signerGrantId: string; identityInputRevision: number;
}>, source: PracticeAdultInputs | null) {
  if (!source) return { state: 'unavailable' } as const;
  const { approval, permit, filingDetails } = source;
  const validId = (id: string) => typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id;
  const currentPerson = (row: NonNullable<typeof permit | typeof filingDetails>) =>
    row.taxFilingCaseId === expected.taxFilingCaseId && row.taxYear === expected.taxYear
    && row.taxpayerSubjectId === expected.taxpayerSubjectId && row.taxpayerUserId === expected.taxpayerUserId
    && row.inputRevision === expected.identityInputRevision && positiveRevision(row.revision) && validId(row.id);
  if (!permit || !currentPerson(permit) || permit.current !== true || permit.purpose !== 'form-8879-practice'
    || permit.signerGrantId !== expected.signerGrantId || !approval.evidence || !approval.decision
    || !validId(approval.decision.id) || !validId(approval.evidence.id) || !validId(approval.submission.id)
    || permit.evidenceVersionId !== approval.evidence.id || approval.hasIdentityHold !== false
    || approval.scope.taxFilingCaseId !== expected.taxFilingCaseId || approval.scope.taxYear !== expected.taxYear
    || approval.scope.taxpayerSubjectId !== expected.taxpayerSubjectId
    || approval.currentInputRevision !== expected.identityInputRevision
    || approval.submission.submittedByUserId !== expected.taxpayerUserId
    || !documentCollectionDecision(approval).allowed) return { state: 'unavailable' } as const;
  if (!filingDetails || !currentPerson(filingDetails) || permit.filingDetailsId !== filingDetails.id
    || permit.filingDetailsRevision !== filingDetails.revision) return { state: 'unavailable' } as const;
  const missing = [];
  if (filingDetails.streetAddressPresent !== true) missing.push('streetAddress');
  if (filingDetails.fullSsnPresent !== true) missing.push('ssn');
  if (missing.length) return { state: 'incomplete', missing } as const;
  return { state: 'practice-only', references: [
    permit.id, permit.revision, filingDetails.id, filingDetails.revision, approval.decision.id,
    approval.submission.id, approval.evidence.id, approval.evidence.revision, approval.evidence.policyVersion,
  ] } as const;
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
