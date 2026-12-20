export type FilingJurisdiction = { kind: 'federal' } | { kind: 'state'; stateCode: string };

export type FilingAttemptStatus = 'SUBMITTED' | 'VALIDATION_FAILED' | 'ACCEPTED' | 'REJECTED_RETRYABLE' | 'REJECTED_FINAL';
export type FilingReportedOutcome = Extract<FilingAttemptStatus, 'ACCEPTED' | 'REJECTED_RETRYABLE' | 'REJECTED_FINAL'>;
export type FilingNextAction = 'none' | 'await-acknowledgment' | 'staff-correction' | 'staff-follow-up';

export type ClientFilingSummary = {
  taxFilingCaseId: string;
  jurisdictions: ReadonlyArray<{
    jurisdiction: FilingJurisdiction;
    /** Dashboard only. The most recent attempt for each agency can belong to a different version. */
    approval?: Readonly<{ returnVersionId: string; reviewRevision: number }>;
    status: FilingAttemptStatus | 'NOT_CREATED';
    attemptNumber: number | null;
    recordedAt: string | null;
    nextAction: FilingNextAction;
  }>;
};

export type FilingViewer = {
  taxFilingCaseId: string;
  expectedViewerUserId: string;
  expectedViewerSessionId: string;
};

type FilingCommandBase = FilingViewer & {
  jurisdiction: FilingJurisdiction;
  requestId: string;
  expectedRevision: number;
  expectedGrantId: string;
};

type FilingStart = FilingCommandBase & {
  returnVersionId: string;
  reviewRevision: number;
  artifactVersionId: string;
  previousAttemptId: string | null;
};

export type PracticeFilingCommand =
  | (FilingStart & { action: 'release' })
  | (FilingStart & { action: 'validation-failed'; reason: string; practiceDueAt: string })
  | (FilingCommandBase & {
    action: 'observe';
    attemptId: string;
    evidenceReference: string;
    occurredAt: string;
  } & ({ outcome: 'ACCEPTED' } | { outcome: 'REJECTED_RETRYABLE' | 'REJECTED_FINAL'; reason: string; practiceDueAt: string }));

export type PracticeFilingReceipt = {
  eventId: string;
  requestId: string;
  taxFilingCaseId: string;
  revision: number;
  jurisdiction: FilingJurisdiction;
  attemptId: string;
  attemptNumber: number;
  previousAttemptId: string | null;
  returnVersionId: string;
  reviewRevision: number;
  artifactVersionId: string;
  artifactSha256: string;
  action: PracticeFilingCommand['action'] | 'evidence-conflict';
  status: FilingAttemptStatus;
  reportedStatus: FilingReportedOutcome | null;
  reason: string | null;
  evidenceReference: string | null;
  practiceDueAt: string | null;
  occurredAt: string;
  recordedAt: string;
  actorUserId: string;
  nextAction: FilingNextAction;
};

export type FilingReleaseOption = {
  jurisdiction: FilingJurisdiction;
  returnVersionId: string;
  reviewRevision: number;
  artifactVersionId: string;
  artifactSha256: string;
  previousAttemptId: string | null;
};

export type FilingObservationOption = {
  jurisdiction: FilingJurisdiction;
  attemptId: string;
  attemptNumber: number;
  occurredAt: string;
};

export type StaffFilingHistory = ClientFilingSummary & {
  revision: number;
  permissions: ReadonlyArray<'release' | 'reconcile'>;
  grantIds: Readonly<Partial<Record<'release' | 'reconcile', string>>>;
  releaseOptions: readonly FilingReleaseOption[];
  observationOptions: readonly FilingObservationOption[];
  entries: readonly PracticeFilingReceipt[];
  beforeRevision: number | null;
};
