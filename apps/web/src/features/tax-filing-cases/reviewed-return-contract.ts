/** Shared display and command contract. Authority is resolved by the server;
 * these values never grant permission to approve, sign, or read stored bytes. */
import type { IntakeReviewConfirmation } from '../client-account/intake-contracts';
import type { ClientFilingSummary } from './filing-attempt-contract';

export type ReturnOutcome = 'refund' | 'due' | 'even' | 'unknown';
export type ReturnResult = Readonly<(
  { jurisdiction: 'federal' } | { jurisdiction: 'state'; stateCode: string }
) & { outcome: ReturnOutcome; amountCents: number | null }>;

/** Application artifact identifiers, not a storage bucket, key, or URL. */
export type ReturnArtifactSelection = Readonly<{ artifactId: string; artifactVersionId: string }>;
export type ReturnArtifact = ReturnArtifactSelection & Readonly<{
  sha256: string;
  sizeBytes: number;
  contentType: 'application/pdf';
}>;

export type ReturnSourceBinding = Readonly<{
  sourceSubmissionId: string;
  sourceReviewToken: string;
  sourceDocumentVersionIds: readonly string[];
}>;

export type PreparedReturnVersion = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  returnVersionId: string;
  returnRevision: number;
  source: ReturnSourceBinding;
  returnCopy: ReturnArtifact | null;
  form8879: ReturnArtifact | null;
  results: readonly ReturnResult[];
  agreedPreparationFeeCents: number | null;
}>;

export type ReturnReviewPhase = 'draft' | 'in-review' | 'approved' | 'changes-requested' | 'declined';
export type ReturnReviewAction = 'record' | 'submit-review' | 'approve' | 'request-changes' | 'decline';

export type ReturnReviewEvent = Readonly<{
  eventId: string;
  requestId: string;
  taxFilingCaseId: string;
  returnVersionId: string;
  reviewRevision: number;
  action: ReturnReviewAction;
  phase: ReturnReviewPhase;
  actorKind: 'staff' | 'client';
  actorUserId: string;
  reason: string | null;
  recordedAt: string;
}>;

export type ReturnReviewSnapshot = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  reviewRevision: number;
  phase: ReturnReviewPhase;
  version: PreparedReturnVersion;
  approval: ReturnReviewEvent | null;
  lastEvent: ReturnReviewEvent;
}>;

/** Staff chooses a server-admitted artifact and provides results. The service
 * resolves artifact receipts, subject, source, case year and actual authority. */
export type ReturnReviewExpected = Readonly<{
  taxFilingCaseId: string;
  expectedViewerUserId: string;
  expectedViewerSessionId: string;
  expectedCaseRevision: number;
  expectedReviewRevision: number;
  expectedReturnVersionId: string | null;
  requestId: string;
}>;
export type RecordPreparedReturn = ReturnReviewExpected & Readonly<{
  action: 'record';
  sourceSubmissionId: string;
  returnCopy: ReturnArtifactSelection | null;
  form8879: ReturnArtifactSelection | null;
  results: readonly ReturnResult[];
  agreedPreparationFeeCents: number | null;
}>;
export type ReturnReviewCommand = RecordPreparedReturn | (ReturnReviewExpected & (
  Readonly<{ action: 'submit-review' | 'approve' }> |
  Readonly<{ action: 'request-changes'; reason: string }> |
  Readonly<{ action: 'decline'; reason?: string }>
));

/** Permission-filtered response. The owner service supplies the allowed actions;
 * the browser must not infer them from the phase or the actor's display label. */
export type StaffReturnReview = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  caseRevision: number;
  sourceSubmissionId: string;
  sourceMatchesCurrent: boolean;
  requiredStateCodes: readonly string[];
  record: ReturnReviewSnapshot | null;
  allowedActions: readonly ReturnReviewAction[];
  /** Only eligible exact version choices; no storage locator is serialized. */
  artifacts: readonly Readonly<{ kind: 'return-copy' | 'form-8879'; artifact: ReturnArtifact }>[];
}>;

export type ReturnReviewAcknowledgment = Readonly<{
  receipt: ReturnReviewEvent;
  matchesCurrent: boolean;
}>;

export type ClientReviewedReturn = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  caseRevision: number;
  reviewRevision: number;
  returnVersionId: string | null;
  phase: ReturnReviewPhase | 'unavailable' | 'not-prepared';
  /** Published summary only, never an internal storage locator or Staff note. */
  published: Readonly<{
    approvedAt: string;
    results: readonly ReturnResult[];
    agreedPreparationFeeCents: number | null;
    returnCopy: ReturnArtifact;
  }> | null;
  allowedActions: readonly ('request-changes' | 'decline')[];
  /** An exact Case read found a saved filing release for this approved view. */
  filingReleased?: true;
  /** Saved time only for the admitted client's current correction. */
  currentClientChangeRequestedAt?: string;
}>;

/** Dashboard receives this with its existing native account admission. */
export type ClientReviewedReturnDashboard = Readonly<{
  review: ClientReviewedReturn;
  submission: IntakeReviewConfirmation;
  receivedFileCount: number;
  filingSummary?: ClientFilingSummary;
}>;
