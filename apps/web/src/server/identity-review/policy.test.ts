import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  IdentityApprovalContext, IdentityCollectionPolicy, IdentityEvidenceVersion, IdentityReviewDecision, IdentityScope,
  IdentitySubmission, IdentityUploadContext, IdentityUploadIntent,
} from './contracts';

// Native Node TypeScript loading keeps this bounded test independent of app
// imports, typegen, build output, packages, database and shared runtime state.
const policy = await import(new URL('./policy.ts', import.meta.url).href) as typeof import('./policy');
const scope: IdentityScope = {
  taxFilingCaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taxYear: 2026,
  taxpayerSubjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', purpose: 'document_collection',
};
const activePolicy: IdentityCollectionPolicy = {
  policyVersion: 'manual-package-v1', custodyActive: true, retentionActive: true, fileSafetyActive: true,
};
const evidence: IdentityEvidenceVersion = {
  ...scope, id: 'evidence-v1', inputRevision: 1, artifactId: 'opaque-artifact', artifactVersion: 'opaque-version',
  policyVersion: 'manual-package-v1', custodyState: 'active', retentionState: 'active', safetyState: 'safe', revision: 1,
};
const submission: IdentitySubmission = {
  ...scope, id: 'submission-1', inputRevision: 1, submissionRevision: 1, evidenceVersionId: evidence.id,
  policyVersion: activePolicy.policyVersion!, submittedByUserId: 'native-client', submittedAt: new Date('2026-11-09T12:00:00Z'),
};
const approved: IdentityReviewDecision = {
  ...scope, id: 'decision-1', submissionId: submission.id, submissionRevision: 1, inputRevision: 1,
  claimId: 'claim-1', claimRevision: 1, reviewerUserId: 'native-admin',
  reviewerGrantId: 'grant-1', reviewerGrantRevision: 2, reviewerMembershipRevision: 3,
  outcome: 'approved', attestation: { governmentPhotoIdCurrent: true, nameAndDateOfBirthMatch: true },
};
const current = { scope, currentInputRevision: 1, currentSubmissionRevision: 1, submission };
const approval: IdentityApprovalContext = { ...current, hasIdentityHold: false, decision: approved, evidence, policy: activePolicy };
const upload: IdentityUploadContext = {
  scope, actorUserId: 'native-client', currentSession: true, canUpload: true,
  currentInputRevision: 1, currentSubmissionRevision: 1, policy: activePolicy, approval,
};
const intent: IdentityUploadIntent = {
  ...scope, uploaderUserId: upload.actorUserId, purposeOfUpload: 'tax_document', inputRevision: 1,
  submissionRevision: 1, policyVersion: 'manual-package-v1',
};
function denied(value: ReturnType<typeof policy.collectionDecision>, reason: string) {
  assert.deepEqual(value, { allowed: false, reason });
}

test('all real collection is closed unless custody, retention and safety policies are active', () => {
  assert.deepEqual(policy.collectionDecision(activePolicy), { allowed: true });
  for (const field of ['custodyActive', 'retentionActive', 'fileSafetyActive'] as const) {
    const inactive = { ...activePolicy, [field]: false };
    denied(policy.collectionDecision(inactive), 'COLLECTION_UNAVAILABLE');
    denied(policy.inputRevisionDecision({ policy: inactive, currentSession: true, canManageSubject: true,
      currentInputRevision: 0, nextInputRevision: 1, hasApprovedHistory: false, correctionRequested: false }), 'COLLECTION_UNAVAILABLE');
    denied(policy.uploadStartDecision({ ...upload, policy: inactive }, 'identity_evidence'), 'COLLECTION_UNAVAILABLE');
    denied(policy.uploadCompletionDecision({ ...upload, policy: inactive }, { ...intent, purposeOfUpload: 'identity_evidence' }), 'COLLECTION_UNAVAILABLE');
  }
  for (const version of [null, '', ' ']) denied(policy.collectionDecision({ ...activePolicy, policyVersion: version }), 'COLLECTION_UNAVAILABLE');
});

test('scope includes case, subject, year and purpose; no global verified account', () => {
  assert.equal(policy.sameIdentityScope(scope, { ...scope }), true);
  for (const changed of [{ taxFilingCaseId: 'another-case' }, { taxpayerSubjectId: 'spouse' }, { taxYear: 2025 },
    { taxYear: 1800 }, { taxpayerSubjectId: '' }, { purpose: 'signing' }]) {
    assert.equal(policy.sameIdentityScope(scope, { ...scope, ...changed } as IdentityScope), false);
    denied(policy.documentCollectionDecision({ ...approval, scope: { ...scope, ...changed } as IdentityScope }), 'SCOPE_CHANGED');
  }
});

test('self edits advance exactly one revision before approval; later edits need an authorized correction', () => {
  const edit = { policy: activePolicy, currentSession: true, canManageSubject: true,
    currentInputRevision: 1, nextInputRevision: 2, hasApprovedHistory: false, correctionRequested: false };
  assert.equal(policy.inputRevisionDecision(edit).allowed, true);
  denied(policy.inputRevisionDecision({ ...edit, hasApprovedHistory: true }), 'CORRECTION_REQUEST_REQUIRED');
  assert.equal(policy.inputRevisionDecision({ ...edit, hasApprovedHistory: true, correctionRequested: true }).allowed, true);
  for (const revision of [0, -1, 1, 3, 1.5, 2147483647]) denied(policy.inputRevisionDecision({ ...edit, nextInputRevision: revision }), 'INVALID_REVISION');
  denied(policy.inputRevisionDecision({ ...edit, currentSession: false }), 'ACCESS_DENIED');
  denied(policy.inputRevisionDecision({ ...edit, canManageSubject: false }), 'ACCESS_DENIED');
});

test('document collection consumes the exact retained approval and never upgrades pending or mismatched decisions', () => {
  assert.equal(policy.documentCollectionDecision(approval).allowed, true);
  for (const decision of [null, { ...approved, outcome: 'changes-requested' as const },
    { ...approved, taxpayerSubjectId: 'spouse' }, { ...approved, taxYear: 2025 },
    { ...approved, submissionId: 'older-submission' }, { ...approved, inputRevision: 2 },
    { ...approved, submissionRevision: 2 }, { ...approved, attestation: null }]) {
    denied(policy.documentCollectionDecision({ ...approval, decision }), 'IDENTITY_APPROVAL_REQUIRED');
  }
  denied(policy.documentCollectionDecision({ ...approval, evidence: { ...evidence, artifactVersion: '' } }), 'EVIDENCE_UNAVAILABLE');
});

test('retained approval requires both manual attestations; safe bytes cannot replace them', () => {
  for (const attestation of [null, { governmentPhotoIdCurrent: false, nameAndDateOfBirthMatch: true },
    { governmentPhotoIdCurrent: true, nameAndDateOfBirthMatch: false }]) {
    denied(policy.documentCollectionDecision({ ...approval, decision: { ...approved, attestation } }), 'IDENTITY_APPROVAL_REQUIRED');
  }
});

test('artifact scope, safety, retention and policy remain current even after approval', () => {
  for (const version of [null, { ...evidence, id: 'replacement-evidence' },
    { ...evidence, inputRevision: 2 }, { ...evidence, taxpayerSubjectId: 'spouse' },
    { ...evidence, taxFilingCaseId: 'another-case' }, { ...evidence, taxYear: 2025 },
    { ...evidence, safetyState: 'pending' as const }, { ...evidence, safetyState: 'rejected' as const },
    { ...evidence, retentionState: 'expired' as const }, { ...evidence, custodyState: 'unavailable' as const }]) {
    denied(policy.documentCollectionDecision({ ...approval, evidence: version }), 'EVIDENCE_UNAVAILABLE');
  }
  denied(policy.documentCollectionDecision({ ...approval, evidence: { ...evidence, policyVersion: 'old-policy' } }), 'POLICY_CHANGED');
  denied(policy.documentCollectionDecision({ ...approval, policy: { ...activePolicy, policyVersion: 'new-policy' } }), 'POLICY_CHANGED');
});

test('holds and superseding revisions block new collection without rewriting historical approval', () => {
  const retained = structuredClone(approved);
  denied(policy.documentCollectionDecision({ ...approval, hasIdentityHold: true }), 'IDENTITY_HOLD');
  denied(policy.documentCollectionDecision({ ...approval, currentInputRevision: 2 }), 'INPUT_CHANGED');
  denied(policy.documentCollectionDecision({ ...approval, currentSubmissionRevision: 2 }), 'SUBMISSION_CHANGED');
  assert.deepEqual(approved, retained);
});

test('consuming a retained accepted decision does not reauthorize its original reviewer', () => {
  // Original review authorization is checked and recorded by the locked writer.
  // This consumer checks the accepted scope/version, not the former Admin's
  // current membership or a grant that may have been revoked since that decision.
  const historical = { ...approved, reviewerUserId: 'former-admin', reviewerGrantId: 'retired-grant',
    reviewerGrantRevision: 1, reviewerMembershipRevision: 1 };
  assert.equal(policy.documentCollectionDecision({ ...approval, decision: historical }).allowed, true);
  denied(policy.documentCollectionDecision({ ...approval, decision: { ...historical, inputRevision: 2 } }), 'IDENTITY_APPROVAL_REQUIRED');
});

test('identity evidence is purpose-limited before approval; tax documents require current approval', () => {
  assert.equal(policy.uploadStartDecision({ ...upload, approval: null, currentSubmissionRevision: 0 }, 'identity_evidence').allowed, true);
  denied(policy.uploadStartDecision({ ...upload, approval: null }, 'tax_document'), 'IDENTITY_APPROVAL_REQUIRED');
  assert.equal(policy.uploadStartDecision(upload, 'tax_document').allowed, true);
  denied(policy.uploadStartDecision({ ...upload, approval: { ...approval, hasIdentityHold: true } }, 'tax_document'), 'IDENTITY_HOLD');
  denied(policy.uploadStartDecision({ ...upload, currentInputRevision: 2 }, 'tax_document'), 'UPLOAD_BINDING_CHANGED');
  denied(policy.uploadStartDecision({ ...upload, canUpload: false }, 'identity_evidence'), 'ACCESS_DENIED');
  denied(policy.uploadStartDecision(upload, 'signing' as IdentityUploadIntent['purposeOfUpload']), 'IDENTITY_APPROVAL_REQUIRED');
});

test('completion rechecks the stored intent against account, scope, input, submission, policy and current session', () => {
  assert.equal(policy.uploadCompletionDecision(upload, intent).allowed, true);
  for (const changed of [{ uploaderUserId: 'another-client' }, { taxFilingCaseId: 'other-case' },
    { taxpayerSubjectId: 'spouse' }, { taxYear: 2025 }, { inputRevision: 2 }, { submissionRevision: 2 }]) {
    denied(policy.uploadCompletionDecision(upload, { ...intent, ...changed }), 'UPLOAD_BINDING_CHANGED');
  }
  denied(policy.uploadCompletionDecision({ ...upload, currentSession: false }, intent), 'ACCESS_DENIED');
  denied(policy.uploadCompletionDecision({ ...upload, canUpload: false }, intent), 'ACCESS_DENIED');
  denied(policy.uploadCompletionDecision({ ...upload, currentInputRevision: 2 }, intent), 'UPLOAD_BINDING_CHANGED');
  denied(policy.uploadCompletionDecision({ ...upload, approval: { ...approval, hasIdentityHold: true } }, intent), 'IDENTITY_HOLD');
  denied(policy.uploadCompletionDecision(upload, { ...intent, policyVersion: 'old-policy' }), 'POLICY_CHANGED');
  denied(policy.uploadCompletionDecision({ ...upload, approval: null }, intent), 'IDENTITY_APPROVAL_REQUIRED');
  assert.equal(policy.uploadCompletionDecision({ ...upload, approval: null }, { ...intent, purposeOfUpload: 'identity_evidence' }).allowed, true);
});
