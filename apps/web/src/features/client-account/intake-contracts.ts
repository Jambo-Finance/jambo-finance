import type { AccountProfile } from '../authentication/account-contract';
import type { SessionPolicyStatus } from '../authentication/session-policy-contract';

/** C1 client/server contract. Draft claims do not establish tax eligibility or identity approval. */
export type FilingStatus = 'single' | 'marriedFilingJointly' | 'marriedFilingSeparately'
  | 'headOfHousehold' | 'qualifyingSurvivingSpouse';

export type IntakeAnswers = {
  filingStatus: FilingStatus | null;
  /** The server validates the supported two-letter US state code. */
  residenceState: string | null;
  /** Nullable draft answer; the server accepts only integers from 0 through 99. */
  dependentCount: number | null;
};

export type IntakeDraftSummary = {
  taxFilingCaseId: string;
  taxYear: 2026;
  /** Zero denotes an authorized existing draft with no saved intake yet. */
  revision: number;
  /** ISO timestamp; revision zero uses the existing case's updatedAt. */
  updatedAt: string;
  /** Only returned by the Dashboard list projection. Zero is a valid count. */
  answeredCount?: number;
};

export type IntakeRecord = Omit<IntakeDraftSummary, 'answeredCount'> & { answers: IntakeAnswers };
export type IntakeListInput = Record<string, never> | { includeProgress: true };
export type IntakeListResult = { viewerUserId: string; drafts: IntakeDraftSummary[] };
export type IntakeResult = { viewerUserId: string; intake: IntakeRecord };
export type IntakeOpenInput = Record<string, never>
  | { preferredTaxFilingCaseId: string; exactTaxFilingCaseId?: never }
  | { exactTaxFilingCaseId: string; preferredTaxFilingCaseId?: never };
export type IntakeOpenResult = (IntakeListResult & { kind: 'chooser' }) | (IntakeResult & { kind: 'selected' });
export type IntakeAdmissionInput = { open: IntakeOpenInput; expectedViewerUserId?: string };
export type IntakeAdmissionDraft = IntakeOpenResult
  | { kind: 'unavailable'; code: 'FORBIDDEN' | 'INTAKE_CHANGED' | 'INTAKE_UNAVAILABLE' };
export type IntakeAdmission = {
  session: SessionPolicyStatus;
  profile: AccountProfile | null;
  draft: IntakeAdmissionDraft | null;
};

/** Types describe input only. Native identity and authority are always server-derived. */
export type IntakeRequest =
  | { operation: 'list'; input: IntakeListInput }
  | { operation: 'admit'; input: IntakeAdmissionInput }
  | { operation: 'open'; input: IntakeOpenInput }
  | { operation: 'read'; input: { taxFilingCaseId: string } }
  | { operation: 'create-or-resume'; input: { taxYear: 2026; requestId: string } }
  | { operation: 'save'; input: {
    taxFilingCaseId: string; expectedRevision: number; requestId: string; answers: IntakeAnswers;
  } };

export type IntakeOperation = IntakeRequest['operation'];
export type IntakeErrorCode = 'INVALID_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN'
  | 'INTAKE_SELECTION_REQUIRED' | 'INTAKE_CHANGED' | 'REQUEST_KEY_REUSED' | 'INTAKE_UNAVAILABLE';
