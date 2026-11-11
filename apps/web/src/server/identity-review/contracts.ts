/** Pure transaction facts, not HTTP DTOs or credentials. Services resolve native
 * identity and lock/recheck current access before using these policies, and again
 * before completion. Tax year comes from the retained tax filing case. */
export type IdentityScope = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  taxpayerSubjectId: string;
  purpose: 'document_collection';
}>;

export type IdentityCollectionPolicy = Readonly<{
  policyVersion: string | null;
  custodyActive: boolean;
  retentionActive: boolean;
  fileSafetyActive: boolean;
}>;

export type IdentityEvidenceVersion = IdentityScope & Readonly<{
  id: string;
  inputRevision: number;
  artifactId: string;
  artifactVersion: string;
  policyVersion: string;
  custodyState: 'pending' | 'active' | 'unavailable';
  retentionState: 'pending' | 'active' | 'expired';
  safetyState: 'pending' | 'safe' | 'rejected' | 'unavailable';
  revision: number;
}>;

/** This immutable row references one immutable name/DOB input and evidence
 * version. Neither a later account-name edit nor a later artifact may replace it. */
export type IdentitySubmission = IdentityScope & Readonly<{
  id: string;
  inputRevision: number;
  submissionRevision: number;
  evidenceVersionId: string;
  policyVersion: string;
  submittedByUserId: string;
  submittedAt: Date;
}>;

/** Manual checks of the selected package, not an expiry algorithm, external
 * identity result, signing authority or proof that the uploader is pictured. */
export type IdentityApprovalAttestation = Readonly<{
  governmentPhotoIdCurrent: boolean;
  nameAndDateOfBirthMatch: boolean;
}>;

export type IdentityReviewDecision = IdentityScope & Readonly<{
  id: string;
  submissionId: string;
  submissionRevision: number;
  inputRevision: number;
  claimId: string;
  claimRevision: number;
  reviewerUserId: string;
  reviewerGrantId: string;
  reviewerGrantRevision: number;
  reviewerMembershipRevision: number;
  outcome: 'approved' | 'changes-requested';
  attestation: IdentityApprovalAttestation | null;
}>;

export type IdentityPolicyReason =
  | 'COLLECTION_UNAVAILABLE' | 'ACCESS_DENIED' | 'SCOPE_CHANGED'
  | 'INPUT_CHANGED' | 'SUBMISSION_CHANGED' | 'INVALID_REVISION'
  | 'EVIDENCE_UNAVAILABLE' | 'POLICY_CHANGED' | 'CORRECTION_REQUEST_REQUIRED'
  | 'IDENTITY_APPROVAL_REQUIRED' | 'IDENTITY_HOLD' | 'UPLOAD_BINDING_CHANGED';

export type IdentityPolicyDecision = Readonly<{ allowed: true }> | Readonly<{
  allowed: false;
  reason: IdentityPolicyReason;
}>;

export type IdentityCurrentSubmission = Readonly<{
  scope: IdentityScope;
  currentInputRevision: number;
  currentSubmissionRevision: number;
  submission: IdentitySubmission;
}>;

export type IdentityApprovalContext = IdentityCurrentSubmission & Readonly<{
  hasIdentityHold: boolean;
  decision: IdentityReviewDecision | null;
  evidence: IdentityEvidenceVersion | null;
  policy: IdentityCollectionPolicy;
}>;

export type IdentityUploadIntent = IdentityScope & Readonly<{
  uploaderUserId: string;
  purposeOfUpload: 'identity_evidence' | 'tax_document';
  inputRevision: number;
  submissionRevision: number;
  policyVersion: string;
}>;

export type IdentityUploadContext = Readonly<{
  scope: IdentityScope;
  actorUserId: string;
  currentSession: boolean;
  canUpload: boolean;
  currentInputRevision: number;
  currentSubmissionRevision: number;
  policy: IdentityCollectionPolicy;
  approval: IdentityApprovalContext | null;
}>;
