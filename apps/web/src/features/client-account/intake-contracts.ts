import type { AccountProfile } from '../authentication/account-contract';
import type { SessionPolicyStatus } from '../authentication/session-policy-contract';

/** C1 client/server contract. Draft claims do not establish tax eligibility or identity approval. */
export type FilingStatus = 'single' | 'marriedFilingJointly' | 'marriedFilingSeparately'
  | 'headOfHousehold' | 'qualifyingSurvivingSpouse';

export const intakeFilingStatuses: readonly FilingStatus[] = ['single', 'marriedFilingJointly',
  'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse'];

type GuidedChoice = 'yes' | 'no' | 'unsure';

export const householdConfirmationTopics = ['otherClaimant', 'custodyOrRelease', 'jointReturn'] as const;
export type HouseholdConfirmationTopic = (typeof householdConfirmationTopics)[number];
export type HouseholdConfirmationInput = Readonly<{
  scopePersonIds: readonly string[];
  answers: readonly Readonly<{ personId: string } & Partial<Record<HouseholdConfirmationTopic, GuidedChoice>>>[];
}>;
export type GuidedHouseholdConfirmationAnswer = Readonly<{
  answer: GuidedChoice;
  scopeRevision: number;
  actorUserId: string;
  confirmedAtUtc: string;
}>;
export type GuidedHouseholdConfirmation = Readonly<{
  taxYear: 2026;
  questionVersion: 1;
  /** Client-reported facts. An empty list means an earlier confirmation needs renewal. */
  people: readonly Readonly<{ personId: string } & Partial<Record<HouseholdConfirmationTopic, GuidedHouseholdConfirmationAnswer>>>[];
}>;

/** Null means the client chose to provide the name on this employer's W-2. */
export type GuidedEmployer = Readonly<{ id: string; name: string | null }>;
export type GuidedForm1099 = Readonly<{
  id: string;
  /** Explicit client choice for one acknowledged current whole-form version, not a printed value or a safety grant. */
  staffReadPrintedDetailsVersionId?: string;
  type?: '1099-nec' | '1099-misc' | '1099-k' | '1099-int' | '1099-div' | '1099-r' | '1099-g' | 'ssa-1099' | 'other' | 'unsure';
  payer?: string | null;
  /** Null means unrelated to a listed business; unsure remains a review answer. */
  businessId?: string | null;
  purpose?: 'business' | 'personal-sales' | 'gifts-reimbursements' | 'mixed' | 'unsure';
}>;
export type GuidedDependent = Readonly<{
  id: string;
  name: string;
  relationship?: 'child' | 'stepchild' | 'foster-child' | 'sibling' | 'grandchild' | 'parent' | 'other-relative' | 'other' | 'unsure';
  birthDate?: string;
  monthsAtHome?: number | 'unsure';
  fullTimeStudent?: GuidedChoice;
  disabled?: GuidedChoice;
  selfSupport?: GuidedChoice;
  filerSupport?: GuidedChoice;
  jointReturn?: GuidedChoice;
  otherClaimant?: GuidedChoice;
  custodyOrRelease?: GuidedChoice;
}>;
export type GuidedBusiness = Readonly<{
  id: string;
  name: string;
  activity?: string;
  payment?: 'cash' | 'card-app' | 'check-bank' | 'mixed' | 'unsure';
  has1099?: GuidedChoice;
  incomeRecords?: GuidedChoice;
  hasExpenses?: GuidedChoice;
  expenseRecords?: GuidedChoice;
  /** Accepted only for questionnaire version 2; retained hidden businesses keep their draft answer. */
  vehicleUse?: GuidedChoice;
}>;

export type GuidedIncomeAnswers = Readonly<{
  wages?: GuidedChoice;
  employers?: readonly GuidedEmployer[];
  business?: GuidedChoice;
  businesses?: readonly GuidedBusiness[];
  businessActivity?: string;
  businessPayment?: 'cash' | 'card-app' | 'check-bank' | 'mixed' | 'unsure';
  business1099?: GuidedChoice;
  businessIncomeRecords?: GuidedChoice;
  businessExpenses?: GuidedChoice;
  businessExpenseRecords?: GuidedChoice;
  has1099Forms?: GuidedChoice;
  forms1099?: readonly GuidedForm1099[];
}>;
export type GuidedJointAnswers = Readonly<{
  spouseId: string;
  spouseName?: string;
  agreement?: GuidedChoice;
  maritalChange?: GuidedChoice;
  differentStates?: GuidedChoice;
  spouseResidenceState?: string;
  uploadChoice?: 'primary' | 'spouse' | 'unsure';
  spouseIncome?: GuidedIncomeAnswers;
}>;

export const refundTransferChoices = ['decline', 'interested', 'undecided'] as const;

/** Versioned draft answers. Hidden branches retain their earlier facts. */
export type GuidedIntakeAnswers = GuidedIncomeAnswers & Readonly<{
  /** Omitted versions identify original history; editable drafts adopt compatible updates on opening. */
  questionnaireVersion?: 1 | 2 | 3;
  /** A question for the preparer. Never consent to share data or enroll. */
  refundTransferInterest?: typeof refundTransferChoices[number];
  hasDependents?: GuidedChoice;
  /** Retained draft people stay hidden when No or Not sure is selected. */
  dependents?: readonly GuidedDependent[];
  householdConfirmation?: GuidedHouseholdConfirmation;
  qualifyingPerson?: 'child' | 'parent' | 'other' | 'none' | 'unsure';
  homeCosts?: GuidedChoice;
  joint?: GuidedJointAnswers;
}>;

export function guidedQuestionnaireVersion(guided?: GuidedIntakeAnswers): 1 | 2 | 3 {
  return guided?.questionnaireVersion === 3 ? 3 : guided?.questionnaireVersion === 2 ? 2 : 1;
}

export const currentGuidedQuestionnaireVersion = 3 as const;

export type IntakeAnswers = {
  filingStatus: FilingStatus | null;
  /** The server validates the supported two-letter US state code. */
  residenceState: string | null;
  /** Nullable draft answer; the server accepts only integers from 0 through 99. */
  dependentCount: number | null;
  guided?: GuidedIntakeAnswers;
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
  /** Server-selected presentation only. This grants no document or submission authority. */
  questionnaireMode?: 'questions-only';
};

export type GuidedDocumentSource = Readonly<{
  type: 'employer' | 'business' | 'form1099';
  id: string;
  record: 'w2' | 'income' | 'expenses' | '1099';
  /** Present only for the represented spouse in questionnaire v3. */
  personId?: string;
}>;

/** A stable upload slot within a form. A whole PDF may itself contain multiple rendered pages. */
export type GuidedDocumentPart = 'whole' | `page-${number}`;

export function isGuidedDocumentPart(value: unknown): value is GuidedDocumentPart {
  if (value === 'whole') return true;
  if (typeof value !== 'string' || !value.startsWith('page-')) return false;
  const page = Number(value.slice(5));
  return Number.isSafeInteger(page) && page > 0 && value === `page-${page}`;
}

export function isGuidedW2FormNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= guidedIntakeMaximumReceipts;
}

function w2PageNumber(part: GuidedDocumentPart): number {
  return part === 'whole' ? 1 : Number(part.slice(5));
}

export function nextGuidedW2Part(parts: readonly GuidedDocumentPart[]): GuidedDocumentPart {
  if (!parts.length) return 'whole';
  const occupied = new Set(parts.map(w2PageNumber));
  let next = 1;
  while (occupied.has(next)) next++;
  return `page-${next}`;
}

export function hasCompleteGuidedW2Parts(parts: readonly GuidedDocumentPart[]): boolean {
  if (!parts.length) return false;
  const occupied = new Set(parts.map(w2PageNumber));
  // A legacy page-1 was submitted as the first half of a split form.
  return (parts.includes('whole') || occupied.has(2)) && occupied.size === Math.max(...occupied);
}

export type GuidedDocumentReceipt = Readonly<{
  versionId: string;
  receipt: Readonly<{ documentId: string; versionId: string; sizeBytes: number; sha256: string; state: 'received' }>;
  kind: 'w2' | 'support';
  owner: 'primary' | 'spouse';
  uploadedBy: 'primary' | 'spouse';
  formNumber: number;
  part: GuidedDocumentPart;
  caption: string | null;
  contentType: 'application/pdf' | 'image/jpeg' | 'image/png';
  source?: GuidedDocumentSource;
}>;

/** The caller selects exact submitted/current versions first. Slot "whole" is
 * the original first file and may itself contain multiple rendered pages. */
export function orderedGuidedW2FormFiles(files: readonly GuidedDocumentReceipt[]): GuidedDocumentReceipt[] | null {
  const first = files[0];
  const source = first?.source;
  if (!first || !hasCompleteGuidedW2Parts(files.map(file => file.part))
    || !isGuidedW2FormNumber(first.formNumber) || source?.type !== 'employer' || source.record !== 'w2') return null;
  const ordered = [...files].sort((a, b) => w2PageNumber(a.part) - w2PageNumber(b.part));
  return ordered.every((file, index) => file.kind === 'w2' && file.owner === first.owner && file.formNumber === first.formNumber
    && file.source?.type === 'employer' && file.source.record === 'w2' && file.source.id === source.id
    && file.source.personId === source.personId && file.versionId === file.receipt.versionId
    && w2PageNumber(file.part) === index + 1) ? ordered : null;
}

/** A selected submission keeps group order from the draft. A retake can be
 * acknowledged after later pages, so each whole W-2 uses its page slots. */
export function orderSubmittedFiles(files: readonly GuidedDocumentReceipt[]): GuidedDocumentReceipt[] | null {
  if (!files.length || !isGuidedDocumentReceipts(files)) return null;
  const groups = new Map<string, GuidedDocumentReceipt[]>();
  for (const file of files) {
    const source = file.source;
    const key = file.kind === 'w2' ? JSON.stringify([file.kind, file.owner, source?.type, source?.id,
      source?.record, source?.personId, file.formNumber]) : file.versionId;
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }
  const ordered: GuidedDocumentReceipt[] = [];
  for (const group of groups.values()) {
    const members = group[0].kind === 'w2' ? orderedGuidedW2FormFiles(group) : group;
    if (!members) return null;
    ordered.push(...members);
  }
  return ordered;
}

/** Current processing evidence is separate from immutable receipt/history.
 * Missing evidence means pending. This projection grants no byte access. */
export type IntakeDocumentSafety = Readonly<{
  versionId: string;
  documentId: string;
  sha256: string;
  sizeBytes: number;
  /** Explicit current-slot selection; absent/false never permits preview. */
  current?: boolean;
  status: 'pending' | 'processing' | 'safe' | 'blocked' | 'failed';
  reason: null | 'unsupported' | 'encrypted' | 'malware' | 'timeout' | 'unavailable' | 'integrity';
  checkedAt: string | null;
  /** Selected practice only. The client can hide an expired preview and request fresh status. */
  validUntil?: string;
  preview: null | Readonly<{ id: string; pageCount: number; contentType: 'image/png' }>;
}>;

export type IntakeRecord = Omit<IntakeDraftSummary, 'answeredCount'> & {
  answers: IntakeAnswers;
  /** Set only by the accepted spouse editor. Never part of an answer or a shared link. */
  spouseInvitationId?: string;
  /** Current editing admission for the checked-file controls. Document requests still verify access. */
  checkedDocumentsEnabled?: true;
  /** Presentation hint from the selected draft's server-owned Review policy. */
  ordinaryReviewEnabled?: true;
  /** Current local practice admission. Never stored with answers or an earlier receipt. */
  householdConfirmationEnabled?: true;
  /** Trusted retained references. Questions-only saves never manufacture or replace them. */
  documentReceipts?: readonly GuidedDocumentReceipt[];
};

/** Only new initialization metadata may be removed when choosing a basic filing route. */
export function isPristineQuestionsIntake(record: IntakeRecord): boolean {
  return record.questionnaireMode === 'questions-only' && record.revision === 1
    && record.answers.filingStatus === null && record.answers.residenceState === null
    && record.answers.dependentCount === null
    && (record.answers.guided?.questionnaireVersion === 2 || record.answers.guided?.questionnaireVersion === 3)
    && Object.keys(record.answers.guided).length === 1
    && Array.isArray(record.documentReceipts) && record.documentReceipts.length === 0;
}
export type IntakeListInput = Record<string, never> | { includeProgress: true };
export type IntakeListResult = { viewerUserId: string; drafts: IntakeDraftSummary[] };
/** One admitted document projection; never part of saved answers or command history. */
export type IntakeDocumentSnapshot = Readonly<{
  viewerUserId: string;
  taxFilingCaseId: string;
  revision: number;
  actor: 'primary';
  onBehalfAllowed: boolean;
  items: readonly GuidedDocumentReceipt[];
  safety?: readonly IntakeDocumentSafety[];
  failedUpload: null;
}>;
export type IntakeResult = { viewerUserId: string; intake: IntakeRecord; documents?: IntakeDocumentSnapshot };
/** Only stable identifiers cross this boundary; the server verifies the stored file. */
export type IntakeUploadReceiptInput = Readonly<{
  taxFilingCaseId: string;
  uploadRequestId: string;
  requestId: string;
}>;
export type IntakeUploadReceiptResult = Readonly<{
  viewerUserId: string;
  taxFilingCaseId: string;
  documentReceipt: GuidedDocumentReceipt;
}>;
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

export type IntakeReviewRequirement = Readonly<{
  id: string;
  kind: 'w2' | 'business-income' | 'business-expenses' | 'form1099';
  sourceId: string;
  source?: GuidedDocumentSource;
  status: 'missing' | 'received' | 'checking' | 'blocked' | 'complete';
  versionIds: readonly string[];
}>;
export type IntakeReviewQuestion = Readonly<{ id: string; code: string; sourceId?: string }>;
export type IntakeReviewGate = Readonly<{
  id: 'identity' | 'consent' | 'file-safety' | 'failed-upload' | 'documents';
  status: 'ready' | 'pending' | 'blocked';
}>;
export type IntakeReviewConfirmation = Readonly<{
  id: string;
  requestId: string;
  taxFilingCaseId: string;
  revision: number;
  reviewToken: string;
  sentAt: string;
  mode: 'local-rehearsal' | 'ordinary';
  caseStatus: 'DRAFT' | 'READY_FOR_STAFF';
}>;
/** Public references only. The server freezes the full approved/mock definitions separately. */
export type IntakeReviewVersionSelection = Readonly<{
  id: string;
  ruleSetVersionId: string;
  taxSlayerMappingVersionId: string | null;
  ruleKey: string;
  ruleVersion: number;
  questionnaireVersion: 1 | 2 | 3;
  mappingKey: string | null;
  mappingVersion: number | null;
}>;
export type IntakeReview = Readonly<{
  viewerUserId: string;
  taxFilingCaseId: string;
  taxYear: 2026;
  revision: number;
  answers: IntakeAnswers;
  reviewToken: string;
  checklistVersion: 'guided-local-v1' | 'guided-local-v2' | 'guided-local-v3' | 'guided-office-v3';
  files: readonly GuidedDocumentReceipt[];
  /** Selected packages bind the entire saved draft without sharing its other file receipts. */
  draftFilesHash?: string;
  requirements: readonly IntakeReviewRequirement[];
  questions: readonly IntakeReviewQuestion[];
  gates: readonly IntakeReviewGate[];
  confirmation: IntakeReviewConfirmation | null;
  versionSelection?: IntakeReviewVersionSelection;
}>;
export type IntakeReviewReadInput = Readonly<{
  taxFilingCaseId: string;
  selectedVersionIds?: readonly string[];
}>;
export type IntakeReviewSendInput = IntakeReviewReadInput & Readonly<{
  expectedRevision: number;
  reviewToken: string;
  requestId: string;
  confirmed: true;
}>;
export type IntakeReviewSendResult = Readonly<{ viewerUserId: string; confirmation: IntakeReviewConfirmation }>;

/** A page response is not another ordinary draft Send. The original receipt
 * type and its DRAFT-only client decoder remain unchanged. */
export type IntakePageReplacementConfirmation = Readonly<Omit<IntakeReviewConfirmation, 'caseStatus'> & {
  caseStatus: 'PREP_IN_PROGRESS';
}>;
export type IntakePageReplacementStatus = Readonly<{
  viewerUserId: string; taxFilingCaseId: string; replacementRequestId: string; submissionId: string;
  sourceId: string; formNumber: number; part: GuidedDocumentPart; pageDocumentVersionId: string; documentId: string;
  instruction: string; requestedAt: string; status: 'requested' | 'received' | 'sent';
  replacementFile: GuidedDocumentReceipt | null; safety: IntakeDocumentSafety | null;
  confirmation: IntakePageReplacementConfirmation | null;
}>;
export type IntakePageReplacementSendResult = Readonly<{
  viewerUserId: string; replacementRequestId: string; confirmation: IntakePageReplacementConfirmation;
}>;
export type StaffIntakeSubmissionConfirmation = IntakeReviewConfirmation | IntakePageReplacementConfirmation;

export type StaffIntakeSubmissionSummary = Readonly<{
  id: string;
  taxFilingCaseId: string;
  taxYear: 2026;
  revision: number;
  sentAt: string;
  mode: IntakeReviewConfirmation['mode'];
  ruleSetVersionId: string;
  taxSlayerMappingVersionId: string | null;
}>;
export type StaffIntakeSubmissionList = Readonly<{
  viewer: Readonly<{ userId: string; sessionId: string }>;
  submissions: readonly StaffIntakeSubmissionSummary[];
}>;
export type StaffIntakeSubmissionDetail = Readonly<{
  viewer: Readonly<{ userId: string; sessionId: string }>;
  submission: Readonly<{ confirmation: StaffIntakeSubmissionConfirmation; review: IntakeReview }>;
}>;

/** Types describe input only. Native identity and authority are always server-derived. */
export type IntakeRequest =
  | { operation: 'list'; input: IntakeListInput }
  | { operation: 'admit'; input: IntakeAdmissionInput }
  | { operation: 'open'; input: IntakeOpenInput }
  | { operation: 'read'; input: { taxFilingCaseId: string } }
  | { operation: 'create-or-resume'; input: { taxYear: 2026; requestId: string } }
  | { operation: 'save'; input: {
    taxFilingCaseId: string; expectedRevision: number; requestId: string; answers: IntakeAnswers;
  } }
  | { operation: 'record-upload'; input: IntakeUploadReceiptInput };

export type IntakeOperation = IntakeRequest['operation'];
export type IntakeErrorCode = 'INVALID_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN'
  | 'INTAKE_SELECTION_REQUIRED' | 'INTAKE_CHANGED' | 'REQUEST_KEY_REUSED' | 'INTAKE_UNAVAILABLE';

// The client and local service share partial-draft validation and transport bounds.
export const guidedIntakeMaximumBytes = 262_144;
export const guidedIntakeMaximumReceipts = 100;
const guidedUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const guidedRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const guidedIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && guidedUuid.test(value);

const guidedChoices = new Set(['yes', 'no', 'unsure']);
const householdConfirmationPersonKeys = new Set<string>(['personId', ...householdConfirmationTopics]);

function householdConfirmationPeople(value: unknown, validAnswer: (answer: unknown) => boolean): value is { personId: string }[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 99
    && value.every(person => guidedRecord(person) && guidedIdentifier(person.personId)
      && Object.keys(person).length > 1 && Object.entries(person).every(([key, answer]) =>
        householdConfirmationPersonKeys.has(key) && (key === 'personId' || validAnswer(answer))))
    && new Set(value.map(person => person.personId.toLowerCase())).size === value.length;
}

export function isHouseholdConfirmationInput(value: unknown): value is HouseholdConfirmationInput {
  if (!guidedRecord(value) || Object.keys(value).length !== 2) return false;
  const { scopePersonIds } = value;
  if (!Array.isArray(scopePersonIds) || scopePersonIds.length < 1 || scopePersonIds.length > 99
    || !scopePersonIds.every(guidedIdentifier)) return false;
  const scope = new Set(scopePersonIds.map(id => id.toLowerCase()));
  return scope.size === scopePersonIds.length
    && householdConfirmationPeople(value.answers, answer => guidedChoices.has(answer as string))
    && value.answers.every(person => scopePersonIds.includes(person.personId));
}

function guidedHouseholdConfirmation(value: unknown): boolean {
  return guidedRecord(value) && Object.keys(value).length === 3 && value.taxYear === 2026 && value.questionVersion === 1
    && Array.isArray(value.people) && (value.people.length === 0
    || householdConfirmationPeople(value.people, stamp => guidedRecord(stamp) && Object.keys(stamp).length === 4
      && guidedChoices.has(stamp.answer as string) && Number.isSafeInteger(stamp.scopeRevision) && Number(stamp.scopeRevision) > 0
      && typeof stamp.actorUserId === 'string' && stamp.actorUserId.length > 0
      && typeof stamp.confirmedAtUtc === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(stamp.confirmedAtUtc)
      && Number.isFinite(Date.parse(stamp.confirmedAtUtc)) && new Date(stamp.confirmedAtUtc).toISOString() === stamp.confirmedAtUtc));
}
const qualifyingPeople = new Set(['child', 'parent', 'other', 'none', 'unsure']);
const businessPayments = new Set(['cash', 'card-app', 'check-bank', 'mixed', 'unsure']);
const form1099Types = new Set(['1099-nec', '1099-misc', '1099-k', '1099-int', '1099-div', '1099-r', '1099-g', 'ssa-1099', 'other', 'unsure']);
const form1099Purposes = new Set(['business', 'personal-sales', 'gifts-reimbursements', 'mixed', 'unsure']);
function guidedForms1099(value: unknown, version: 1 | 2 | 3): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return false;
  const valid = value.every(row => guidedRecord(row) && guidedIdentifier(row.id)
    && Object.entries(row).every(([key, answer]) => {
      if (key === 'id') return true;
      if (key === 'staffReadPrintedDetailsVersionId') return version === 3 && guidedIdentifier(answer);
      if (key === 'type') return form1099Types.has(answer as string);
      if (key === 'purpose') return form1099Purposes.has(answer as string);
      if (key === 'payer') return answer === null || typeof answer === 'string' && answer.length <= 120;
      if (key === 'businessId') return answer === null || answer === 'unsure' || guidedIdentifier(answer);
      return false;
    }));
  return valid && new Set(value.map(row => row.id)).size === value.length;
}
const dependentRelationships = new Set(['child', 'stepchild', 'foster-child', 'sibling', 'grandchild', 'parent', 'other-relative', 'other', 'unsure']);
function guidedDependents(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 99) return false;
  const valid = value.every(row => guidedRecord(row) && guidedIdentifier(row.id) && typeof row.name === 'string' && row.name.length <= 120
    && Object.entries(row).every(([key, answer]) => {
      if (key === 'id' || key === 'name') return true;
      if (key === 'relationship') return dependentRelationships.has(answer as string);
      if (key === 'monthsAtHome') return answer === 'unsure' || typeof answer === 'number'
        && Number.isInteger(answer) && answer >= 0 && answer <= 12;
      if (key === 'birthDate') {
        if (answer === 'unsure') return true;
        if (typeof answer !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(answer) || answer < '0001-01-01' || answer > '2026-12-31') return false;
        const calendar = new Date(`${answer}T00:00:00Z`);
        return Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === answer;
      }
      return ['fullTimeStudent', 'disabled', 'selfSupport', 'filerSupport', ...householdConfirmationTopics].includes(key)
        && guidedChoices.has(answer as string);
    }));
  return valid && new Set(value.map(row => row.id)).size === value.length;
}
function guidedSources(value: unknown, business: boolean, questionnaireVersion: 1 | 2 | 3): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return false;
  const valid = value.every(row => guidedRecord(row) && guidedIdentifier(row.id)
    && (!business && row.name === null || typeof row.name === 'string' && row.name.length <= 120)
    && Object.entries(row).every(([key, answer]) => {
      if (key === 'id' || key === 'name') return true;
      if (business && key === 'vehicleUse') return questionnaireVersion >= 2
        && (answer === undefined || guidedChoices.has(answer as string));
      if (business && ['activity', 'payment', 'has1099', 'incomeRecords', 'hasExpenses', 'expenseRecords'].includes(key)
        && answer === undefined) return true;
      if (!business || typeof answer !== 'string') return false;
      if (key === 'activity') return answer.trim().length > 0 && answer.length <= 120;
      if (key === 'payment') return businessPayments.has(answer);
      return ['has1099', 'incomeRecords', 'hasExpenses', 'expenseRecords'].includes(key) && guidedChoices.has(answer);
    }));
  return valid && new Set(value.map(row => row.id)).size === value.length;
}
function guidedIncomeEntry(key: string, answer: unknown, version: 1 | 2 | 3): boolean {
  if (key === 'forms1099') return guidedForms1099(answer, version);
  if (key === 'employers' || key === 'businesses') return guidedSources(answer, key === 'businesses', version);
  if (typeof answer !== 'string') return false;
  if (key === 'businessActivity') return answer.trim().length > 0 && answer.length <= 120;
  if (key === 'businessPayment') return businessPayments.has(answer);
  return ['wages', 'business', 'business1099', 'businessIncomeRecords', 'has1099Forms',
    'businessExpenses', 'businessExpenseRecords'].includes(key) && guidedChoices.has(answer);
}
function guidedJoint(value: unknown): boolean {
  if (!guidedRecord(value) || !guidedIdentifier(value.spouseId)) return false;
  return Object.entries(value).every(([key, answer]) => {
    if (key === 'spouseId') return true;
    if (key === 'spouseName') return typeof answer === 'string' && answer.length <= 120 && !/\p{Cc}/u.test(answer);
    if (['agreement', 'maritalChange', 'differentStates'].includes(key)) return guidedChoices.has(answer as string);
    if (key === 'uploadChoice') return ['primary', 'spouse', 'unsure'].includes(answer as string);
    if (key === 'spouseResidenceState') return typeof answer === 'string' && (answer === 'unsure'
      || 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ').includes(answer));
    return key === 'spouseIncome' && guidedRecord(answer)
      && Object.entries(answer).every(([field, value]) => guidedIncomeEntry(field, value, 3));
  });
}
export function isGuidedIntakeAnswers(value: unknown): value is GuidedIntakeAnswers {
  if (!guidedRecord(value)) return false;
  const version = value.questionnaireVersion === 3 ? 3 : value.questionnaireVersion === 2 ? 2 : 1;
  return Object.entries(value).every(([key, answer]) => {
    if (key === 'questionnaireVersion') return answer === 1 || answer === 2 || answer === 3;
    if (key === 'refundTransferInterest') return version === 3 && refundTransferChoices.some(choice => choice === answer);
    if (key === 'joint') return version === 3 && guidedJoint(answer);
    if (key === 'dependents') return guidedDependents(answer);
    if (key === 'householdConfirmation') return guidedHouseholdConfirmation(answer);
    if (key === 'qualifyingPerson') return qualifyingPeople.has(answer as string);
    if (key === 'hasDependents' || key === 'homeCosts') return guidedChoices.has(answer as string);
    return guidedIncomeEntry(key, answer, version);
  });
}

export function isGuidedDocumentReceipts(value: unknown): value is readonly GuidedDocumentReceipt[] {
  if (!Array.isArray(value) || value.length > guidedIntakeMaximumReceipts) return false;
  const required = ['versionId', 'receipt', 'kind', 'owner', 'uploadedBy', 'formNumber', 'part', 'caption', 'contentType'];
  const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const valid = value.every(row => {
    if (!guidedRecord(row) || !required.every(key => Object.hasOwn(row, key))
      || Object.keys(row).some(key => !required.includes(key) && key !== 'source')
      || !guidedIdentifier(row.versionId)
      || !['w2', 'support'].includes(row.kind as string)
      || !['primary', 'spouse'].includes(row.owner as string)
      || !['primary', 'spouse'].includes(row.uploadedBy as string)
      || !isGuidedW2FormNumber(row.formNumber)
      || row.formNumber > 2 && (row.kind !== 'w2' || !row.source)
      || !isGuidedDocumentPart(row.part)
      || !(row.caption === null || typeof row.caption === 'string' && row.caption.length <= 160)
      || !['application/pdf', 'image/jpeg', 'image/png'].includes(row.contentType as string)) return false;
    const receipt = row.receipt;
    if (!guidedRecord(receipt) || Object.keys(receipt).length !== 5
      || !(guidedIdentifier(receipt.documentId) || digest(receipt.documentId))
      || receipt.versionId !== row.versionId || !digest(receipt.sha256) || receipt.state !== 'received'
      || typeof receipt.sizeBytes !== 'number' || !Number.isInteger(receipt.sizeBytes)
      || receipt.sizeBytes < 1 || receipt.sizeBytes > guidedIntakeMaximumBytes) return false;
    if (!Object.hasOwn(row, 'source')) return true;
    const source = row.source;
    return guidedRecord(source) && Object.keys(source).length === (Object.hasOwn(source, 'personId') ? 4 : 3)
      && (!Object.hasOwn(source, 'personId') || guidedIdentifier(source.personId) && row.owner === 'spouse') && guidedIdentifier(source.id)
      && (source.type === 'employer' && source.record === 'w2' && row.kind === 'w2'
        || source.type === 'business' && ['income', 'expenses'].includes(source.record as string) && row.kind === 'support'
        || source.type === 'form1099' && source.record === '1099' && row.kind === 'support');
  });
  return valid && new Set(value.map(row => row.versionId)).size === value.length;
}

/** Validates the public projection only; the server owns trusted processor proof. */
export function isIntakeDocumentSafety(value: unknown,
  files: readonly Pick<GuidedDocumentReceipt, 'versionId' | 'receipt'>[]): value is readonly IntakeDocumentSafety[] {
  if (!Array.isArray(value) || value.length > files.length) return false;
  const keys = ['versionId', 'documentId', 'sha256', 'sizeBytes', 'status', 'reason', 'checkedAt', 'preview'];
  const receipts = new Map(files.map(file => [file.versionId, file.receipt]));
  const valid = value.every(row => {
    if (!guidedRecord(row) || Object.keys(row).some(key => !keys.includes(key) && key !== 'current' && key !== 'validUntil')
      || keys.some(key => !Object.hasOwn(row, key)) || Object.hasOwn(row, 'current') && typeof row.current !== 'boolean') return false;
    const receipt = typeof row.versionId === 'string' ? receipts.get(row.versionId) : undefined;
    if (!receipt || row.documentId !== receipt.documentId || row.sha256 !== receipt.sha256 || row.sizeBytes !== receipt.sizeBytes) return false;
    if (!['pending', 'processing', 'safe', 'blocked', 'failed'].includes(row.status as string)) return false;
    if (Object.hasOwn(row, 'validUntil') && (row.status !== 'safe' || typeof row.validUntil !== 'string'
      || typeof row.checkedAt !== 'string' || !(Date.parse(row.validUntil) > Date.parse(row.checkedAt))
      || new Date(row.validUntil).toISOString() !== row.validUntil)) return false;
    if (row.status === 'pending' || row.status === 'processing') {
      return row.reason === null && row.checkedAt === null && row.preview === null;
    }
    if (typeof row.checkedAt !== 'string' || !Number.isFinite(Date.parse(row.checkedAt))
      || new Date(row.checkedAt).toISOString() !== row.checkedAt) return false;
    if (row.status !== 'safe') return row.preview === null && (row.status === 'blocked'
      ? ['unsupported', 'encrypted', 'malware'].includes(row.reason as string)
      : ['timeout', 'unavailable', 'integrity'].includes(row.reason as string));
    const preview = row.preview;
    return row.current === true && row.reason === null && guidedRecord(preview) && Object.keys(preview).length === 3
      && guidedIdentifier(preview.id) && preview.contentType === 'image/png'
      && typeof preview.pageCount === 'number' && Number.isInteger(preview.pageCount)
      && preview.pageCount >= 1 && preview.pageCount <= 20;
  });
  return valid && new Set(value.map(row => row.versionId)).size === value.length;
}

/** The fast projection can expose only immutable receipts from this exact admitted draft. */
export function isIntakeDocumentSnapshot(value: unknown, result: Pick<IntakeResult, 'viewerUserId' | 'intake'>): value is IntakeDocumentSnapshot {
  const keys = ['viewerUserId', 'taxFilingCaseId', 'revision', 'actor', 'onBehalfAllowed', 'items', 'failedUpload'];
  if (!guidedRecord(value) || Object.keys(value).some(key => !keys.includes(key) && key !== 'safety') || !keys.every(key => Object.hasOwn(value, key))
    || result.intake.questionnaireMode !== 'questions-only' || value.viewerUserId !== result.viewerUserId
    || value.taxFilingCaseId !== result.intake.taxFilingCaseId || value.revision !== result.intake.revision
    || value.actor !== 'primary' || typeof value.onBehalfAllowed !== 'boolean' || value.failedUpload !== null
    || !isGuidedDocumentReceipts(value.items)
    || Object.hasOwn(value, 'safety') && !isIntakeDocumentSafety(value.safety, value.items)) return false;
  const confirmed = new Map((result.intake.documentReceipts ?? []).map(file => [file.versionId, file]));
  return value.items.length === confirmed.size && value.items.every(file => {
    const saved = confirmed.get(file.versionId);
    return saved !== undefined && file.receipt.documentId === saved.receipt.documentId
      && file.receipt.sha256 === saved.receipt.sha256 && file.receipt.sizeBytes === saved.receipt.sizeBytes
      && file.kind === saved.kind && file.owner === saved.owner && file.uploadedBy === saved.uploadedBy
      && file.formNumber === saved.formNumber && file.part === saved.part && file.caption === saved.caption
      && file.contentType === saved.contentType && file.source?.type === saved.source?.type
      && file.source?.id === saved.source?.id && file.source?.record === saved.source?.record
      && file.source?.personId === saved.source?.personId;
  });
}

export type GuidedIntakeReviewFacts = Pick<IntakeReview, 'checklistVersion' | 'requirements' | 'questions' | 'gates'>;

const guidedReviewText = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value);
const guidedExact = (value: unknown, keys: string[]): value is Record<string, unknown> => guidedRecord(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** Structural facts from the trusted local checklist resolver, shared with its client. */
export function isGuidedIntakeReviewFacts(value: unknown, files: readonly GuidedDocumentReceipt[]): value is GuidedIntakeReviewFacts {
  if (!guidedExact(value, ['checklistVersion', 'requirements', 'questions', 'gates'])
    || !['guided-local-v1', 'guided-local-v2', 'guided-local-v3', 'guided-office-v3'].includes(value.checklistVersion as string)) return false;
  const versions = new Set(files.map(file => file.versionId));
  if (!Array.isArray(value.requirements) || value.requirements.length > 200
    || !value.requirements.every(item => {
      if (!guidedRecord(item)) return false;
      const { source, ...required } = item;
      if (!guidedExact(required, ['id', 'kind', 'sourceId', 'status', 'versionIds'])
        || !guidedReviewText(item.id) || !guidedReviewText(item.sourceId)
        || !['w2', 'business-income', 'business-expenses', 'form1099'].includes(item.kind as string)
        || !['missing', 'received', 'checking', 'blocked', 'complete'].includes(item.status as string)
        || !Array.isArray(item.versionIds) || item.versionIds.length > guidedIntakeMaximumReceipts
        || (item.status === 'complete' || item.status === 'blocked') && item.versionIds.length === 0
        || !item.versionIds.every(id => guidedIdentifier(id) && versions.has(id))
        || new Set(item.versionIds).size !== item.versionIds.length) return false;
      if (!Object.hasOwn(item, 'source')) return true;
      return guidedRecord(source) && guidedExact(source, Object.hasOwn(source, 'personId') ? ['type', 'id', 'record', 'personId'] : ['type', 'id', 'record'])
        && (!Object.hasOwn(source, 'personId') || guidedIdentifier(source.personId)) && source.id === item.sourceId && guidedIdentifier(source.id)
        && (source.type === 'employer' && source.record === 'w2' && item.kind === 'w2'
          || source.type === 'business' && source.record === 'income' && item.kind === 'business-income'
          || source.type === 'business' && source.record === 'expenses' && item.kind === 'business-expenses'
          || source.type === 'form1099' && source.record === '1099' && item.kind === 'form1099');
    }) || new Set(value.requirements.map(item => item.id)).size !== value.requirements.length) return false;
  if (!Array.isArray(value.questions) || value.questions.length > 2_000
    || !value.questions.every(item => guidedRecord(item) && guidedExact(item,
      Object.hasOwn(item, 'sourceId') ? ['id', 'code', 'sourceId'] : ['id', 'code'])
      && guidedReviewText(item.id) && guidedReviewText(item.code)
      && (!Object.hasOwn(item, 'sourceId') || guidedReviewText(item.sourceId)))
    || new Set(value.questions.map(item => item.id)).size !== value.questions.length) return false;
  const gateNames = ['identity', 'consent', 'file-safety', 'failed-upload', 'documents'];
  if (!Array.isArray(value.gates) || value.gates.length !== gateNames.length
    || !value.gates.every(item => guidedExact(item, ['id', 'status']) && gateNames.includes(item.id as string)
      && ['ready', 'pending', 'blocked'].includes(item.status as string))
    || new Set(value.gates.map(item => item.id)).size !== gateNames.length) return false;
  return true;
}
