import type { ReturnArtifact, ReturnSourceBinding } from '../tax-filing-cases/reviewed-return-contract';
import type { PracticeFilingDetails } from './practice-filing-details';

/** Exact displayed documents and current, separately issued practice permission. */
export type PracticeAuthorizationExpected = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  returnVersionId: string;
  returnRevision: number;
  reviewRevision: number;
  approvalEventId: string;
  source: ReturnSourceBinding;
  returnCopy: ReturnArtifact;
  form8879: ReturnArtifact;
  taxpayerSubjectId: string;
  signerGrantId: string;
  signerGrantRevision: number;
  identityInputRevision: number;
  identitySubjectRevision: number;
  jurisdiction: 'federal';
}>;

export type PracticeAuthorizationReceipt = Readonly<{
  id: string;
  requestId: string;
  confirmedAt: string;
  kind: 'practice-only';
  identityProofing: 'not-performed';
  signature: 'not-created';
  expected: PracticeAuthorizationExpected;
}>;

export type PracticeCity = 'Austin' | 'Dallas';
export type PracticeVerification =
  | Readonly<{ step: 'details'; sample: 'primary' | 'spouse'; idPdf: string }>
  | Readonly<{ step: 'review'; reviewId: string; returnOpened: boolean; formOpened: boolean }>
  | Readonly<{ step: 'question'; attemptId: string; city: PracticeCity; failures: number }>
  | Readonly<{ step: 'passed' | 'locked' | 'blocked' }>;

export type PracticeAuthorizationStatus = Readonly<{
  viewerUserId: string;
  taxFilingCaseId: string;
  taxpayerSubjectId: string;
  state: 'ready' | 'practice-recorded' | 'return-changed' | 'return-not-ready';
  expected: PracticeAuthorizationExpected | null;
  currentReceipt: PracticeAuthorizationReceipt | null;
  latestReceipt: PracticeAuthorizationReceipt | null;
  verification?: PracticeVerification;
}>;

export type ConfirmPracticeAuthorization = Readonly<{
  taxFilingCaseId: string;
  taxpayerSubjectId: string;
  expectedViewer: Readonly<{ userId: string; sessionId: string }>;
  requestId: string;
  expected: PracticeAuthorizationExpected;
  confirmed: true;
}>;

export type PracticeAuthorizationResult = Readonly<{
  requestId: string;
  receipt: PracticeAuthorizationReceipt;
  status: PracticeAuthorizationStatus;
}>;

/** Expectations from the current approved-return view; never signer authority. */
export type PracticeAuthorizationBinding = Readonly<{
  taxFilingCaseId: string;
  returnVersionId: string;
  reviewRevision: number;
}>;

export type ReadPracticeAuthorization = PracticeAuthorizationBinding & Readonly<{
  expectedViewer: Readonly<{ userId: string; sessionId: string }>;
}>;

/** The Dashboard may show the next step for this approval. No person, session,
 * signature evidence or verification answers leave the panel. */
export type PracticeSigningStep = PracticeAuthorizationBinding & Readonly<{
  step: 'review' | 'verify' | 'sign' | 'waiting-spouse' | 'waiting-officer' | 'complete';
}>;

export function practiceSigningStep(entry: ReadPracticeAuthorization, verification: PracticeVerification['step'] | undefined,
  current: { role: 'primary' | 'spouse' | 'ero'; signed: boolean; canSign: boolean; copyId: string | null;
    actions: readonly { role: 'primary' | 'spouse' | 'ero' }[] } | null): PracticeSigningStep | null {
  if (!current || current.role === 'ero' || !validReadPracticeAuthorization(entry)) return null;
  // The caller validates the full action sequence. A returning signer may
  // already have signed in another session, before this session's quiz.
  const step = current.copyId ? 'complete'
    : current.signed ? current.actions.length === 1 ? 'waiting-spouse' : 'waiting-officer'
    : current.canSign ? verification === 'passed' ? 'sign' : null
    : verification === 'review' ? 'review' : verification === 'question' ? 'verify' : null;
  const { taxFilingCaseId, returnVersionId, reviewRevision } = entry;
  return step ? { taxFilingCaseId, returnVersionId, reviewRevision, step } : null;
}

export type PracticeAnswer = Readonly<{ entry: ReadPracticeAuthorization; attemptId: string; answer: PracticeCity }>;
export const practicePageQuestionLimit = 500;
export type PracticeReview = Readonly<{ entry: ReadPracticeAuthorization; reviewId: string; reviewed: true }>;

export type PracticeAuthorizationClient = Readonly<{
  read(input: ReadPracticeAuthorization, signal: AbortSignal): Promise<PracticeAuthorizationStatus>;
  saveDetails?(input: Readonly<{ entry: ReadPracticeAuthorization; expected: PracticeAuthorizationExpected;
    details: PracticeFilingDetails }>, signal: AbortSignal): Promise<PracticeAuthorizationStatus>;
  review?(input: PracticeReview, signal: AbortSignal): Promise<PracticeAuthorizationStatus>;
  verify?(input: PracticeAnswer, signal: AbortSignal): Promise<PracticeAuthorizationStatus>;
  confirm(input: ConfirmPracticeAuthorization, signal: AbortSignal): Promise<PracticeAuthorizationResult>;
}>;

const object = (value: unknown): value is Record<string, unknown> => value !== null
  && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => object(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const revision = (value: unknown, zero = false): value is number => typeof value === 'number'
  && Number.isSafeInteger(value) && value >= (zero ? 0 : 1) && value < 2_147_483_647;
const text = (value: unknown, maximum: number): value is string => typeof value === 'string'
  && value.length > 0 && value === value.trim() && value === value.toWellFormed()
  && !value.includes('\u0000') && new TextEncoder().encode(value).length <= maximum;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const instant = (value: unknown): value is string => typeof value === 'string' && value.length <= 40
  && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const viewer = (value: unknown) => exact(value, ['userId', 'sessionId']) && text(value.userId, 256) && text(value.sessionId, 512);

function validArtifact(value: unknown): value is ReturnArtifact {
  return exact(value, ['artifactId', 'artifactVersionId', 'sha256', 'sizeBytes', 'contentType'])
    && uuid(value.artifactId) && uuid(value.artifactVersionId) && hash(value.sha256)
    && typeof value.sizeBytes === 'number' && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0
    && value.contentType === 'application/pdf';
}
function validSource(value: unknown): value is ReturnSourceBinding {
  return exact(value, ['sourceSubmissionId', 'sourceReviewToken', 'sourceDocumentVersionIds'])
    && uuid(value.sourceSubmissionId) && hash(value.sourceReviewToken)
    && Array.isArray(value.sourceDocumentVersionIds) && value.sourceDocumentVersionIds.length > 0
    && value.sourceDocumentVersionIds.every(uuid)
    && new Set(value.sourceDocumentVersionIds).size === value.sourceDocumentVersionIds.length;
}

export function validPracticeAuthorizationBinding(value: unknown): value is PracticeAuthorizationBinding {
  return exact(value, ['taxFilingCaseId', 'returnVersionId', 'reviewRevision'])
    && uuid(value.taxFilingCaseId) && uuid(value.returnVersionId) && revision(value.reviewRevision);
}
export function validReadPracticeAuthorization(value: unknown): value is ReadPracticeAuthorization {
  return exact(value, ['taxFilingCaseId', 'returnVersionId', 'reviewRevision', 'expectedViewer'])
    && uuid(value.taxFilingCaseId) && uuid(value.returnVersionId) && revision(value.reviewRevision) && viewer(value.expectedViewer);
}
export function validPracticeAuthorizationExpected(value: unknown): value is PracticeAuthorizationExpected {
  return exact(value, ['taxFilingCaseId', 'taxYear', 'returnVersionId', 'returnRevision', 'reviewRevision',
    'approvalEventId', 'source', 'returnCopy', 'form8879', 'taxpayerSubjectId', 'signerGrantId',
    'signerGrantRevision', 'identityInputRevision', 'identitySubjectRevision', 'jurisdiction'])
    && uuid(value.taxFilingCaseId) && typeof value.taxYear === 'number' && Number.isInteger(value.taxYear)
    && value.taxYear >= 1900 && value.taxYear <= 9999 && uuid(value.returnVersionId)
    && revision(value.returnRevision) && revision(value.reviewRevision) && uuid(value.approvalEventId)
    && validSource(value.source) && validArtifact(value.returnCopy) && validArtifact(value.form8879)
    && value.returnCopy.artifactId !== value.form8879.artifactId
    && value.returnCopy.artifactVersionId !== value.form8879.artifactVersionId
    && uuid(value.taxpayerSubjectId) && uuid(value.signerGrantId) && revision(value.signerGrantRevision)
    && revision(value.identityInputRevision, true) && revision(value.identitySubjectRevision) && value.jurisdiction === 'federal';
}

/** Stable comparison for the complete displayed expectation, including source order. */
export function practiceAuthorizationExpectedKey(value: PracticeAuthorizationExpected): string {
  const artifact = (item: ReturnArtifact) => [item.artifactId, item.artifactVersionId, item.sha256, item.sizeBytes, item.contentType];
  return JSON.stringify([value.taxFilingCaseId, value.taxYear, value.returnVersionId, value.returnRevision,
    value.reviewRevision, value.approvalEventId, value.source.sourceSubmissionId, value.source.sourceReviewToken,
    value.source.sourceDocumentVersionIds, artifact(value.returnCopy), artifact(value.form8879), value.taxpayerSubjectId,
    value.signerGrantId, value.signerGrantRevision, value.identityInputRevision, value.identitySubjectRevision, value.jurisdiction]);
}
function validReceipt(value: unknown): value is PracticeAuthorizationReceipt {
  return exact(value, ['id', 'requestId', 'confirmedAt', 'kind', 'identityProofing', 'signature', 'expected'])
    && uuid(value.id) && uuid(value.requestId) && instant(value.confirmedAt)
    && value.kind === 'practice-only' && value.identityProofing === 'not-performed' && value.signature === 'not-created'
    && validPracticeAuthorizationExpected(value.expected);
}

export function validPracticeAnswer(value: unknown): value is PracticeAnswer {
  return exact(value, ['entry', 'attemptId', 'answer']) && validReadPracticeAuthorization(value.entry)
    && uuid(value.attemptId) && (value.answer === 'Austin' || value.answer === 'Dallas');
}
export function validPracticeReview(value: unknown): value is PracticeReview {
  return exact(value, ['entry', 'reviewId', 'reviewed']) && validReadPracticeAuthorization(value.entry)
    && uuid(value.reviewId) && value.reviewed === true;
}
function validPracticeVerification(value: unknown): value is PracticeVerification {
  if (exact(value, ['step', 'sample', 'idPdf'])) return value.step === 'details'
    && (value.sample === 'primary' || value.sample === 'spouse') && typeof value.idPdf === 'string'
    && value.idPdf.length <= 4096 && value.idPdf.length % 4 === 0 && /^JVBERi0[A-Za-z0-9+/]+={0,2}$/.test(value.idPdf);
  if (exact(value, ['step', 'reviewId', 'returnOpened', 'formOpened'])) return value.step === 'review'
    && uuid(value.reviewId) && typeof value.returnOpened === 'boolean' && typeof value.formOpened === 'boolean';
  if (exact(value, ['step'])) return value.step === 'passed' || value.step === 'locked' || value.step === 'blocked';
  return exact(value, ['step', 'attemptId', 'city', 'failures']) && value.step === 'question' && uuid(value.attemptId)
    && (value.city === 'Austin' || value.city === 'Dallas') && (value.failures === 0 || value.failures === 1 || value.failures === 2);
}
export function validPracticeAuthorizationStatus(value: unknown): value is PracticeAuthorizationStatus {
  const keys = ['viewerUserId', 'taxFilingCaseId', 'taxpayerSubjectId', 'state', 'expected', 'currentReceipt', 'latestReceipt'];
  if (object(value) && Object.hasOwn(value, 'verification')) {
    if (!validPracticeVerification(value.verification) || !value.expected || value.currentReceipt !== null) return false;
    keys.push('verification');
  }
  if (!exact(value, keys)
    || !text(value.viewerUserId, 256) || !uuid(value.taxFilingCaseId) || !uuid(value.taxpayerSubjectId)
    || !(value.expected === null || validPracticeAuthorizationExpected(value.expected))
    || !(value.currentReceipt === null || validReceipt(value.currentReceipt))
    || !(value.latestReceipt === null || validReceipt(value.latestReceipt))) return false;
  const scoped = (expected: PracticeAuthorizationExpected) => expected.taxFilingCaseId === value.taxFilingCaseId
    && expected.taxpayerSubjectId === value.taxpayerSubjectId;
  if (value.expected && !scoped(value.expected)
    || value.currentReceipt && !scoped(value.currentReceipt.expected)
    || value.latestReceipt && !scoped(value.latestReceipt.expected)) return false;
  if (value.state === 'practice-recorded') return value.expected !== null && value.currentReceipt !== null
    && value.latestReceipt !== null
    && practiceAuthorizationExpectedKey(value.expected) === practiceAuthorizationExpectedKey(value.currentReceipt.expected);
  if (value.currentReceipt !== null) return false;
  if (value.state === 'ready') return value.expected !== null && value.latestReceipt === null;
  if (value.state === 'return-changed') return value.latestReceipt !== null;
  return value.state === 'return-not-ready' && value.expected === null && value.latestReceipt === null;
}
export function validConfirmPracticeAuthorization(value: unknown): value is ConfirmPracticeAuthorization {
  return exact(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'expectedViewer', 'requestId', 'expected', 'confirmed'])
    && uuid(value.taxFilingCaseId) && uuid(value.taxpayerSubjectId) && viewer(value.expectedViewer)
    && uuid(value.requestId) && value.confirmed === true && validPracticeAuthorizationExpected(value.expected)
    && value.expected.taxFilingCaseId === value.taxFilingCaseId && value.expected.taxpayerSubjectId === value.taxpayerSubjectId;
}
export function validPracticeAuthorizationResult(value: unknown): value is PracticeAuthorizationResult {
  return exact(value, ['requestId', 'receipt', 'status']) && uuid(value.requestId) && validReceipt(value.receipt)
    && validPracticeAuthorizationStatus(value.status)
    && value.receipt.expected.taxFilingCaseId === value.status.taxFilingCaseId
    && value.receipt.expected.taxpayerSubjectId === value.status.taxpayerSubjectId;
}
