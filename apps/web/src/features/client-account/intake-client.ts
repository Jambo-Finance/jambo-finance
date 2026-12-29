import { readAccountSessionStatus } from '../staff-session/http-client';
import type { AccountProfile } from '../authentication/account-contract';
import type { PreparationQuoteReference } from '../../server/tax-filing-cases/preparation-quote-model';
import { readAccountProfile } from './account-client';
import type { SpouseIntakeViewer } from './intake-spouse-invitation-contract';
import { guidedIntakeMaximumBytes, guidedIntakeMaximumReceipts, guidedQuestionnaireVersion, isGuidedDocumentPart, isGuidedW2FormNumber, isGuidedIntakeAnswers, isGuidedDocumentReceipts, isGuidedIntakeReviewFacts, isHouseholdConfirmationInput, isIntakeDocumentSafety, isIntakeDocumentSnapshot } from './intake-contracts';
import type {
  GuidedDocumentPart, GuidedDocumentReceipt, GuidedIncomeAnswers,
  HouseholdConfirmationInput,
  IntakeAdmission, IntakeAdmissionDraft, IntakeAdmissionInput, IntakeAnswers, IntakeListInput, IntakeListResult,
  IntakeOpenInput, IntakeOpenResult, IntakeOperation, IntakeResult,
  IntakeReview, IntakeReviewConfirmation, IntakeReviewReadInput, IntakeReviewSendInput, IntakeReviewSendResult,
  IntakeUploadReceiptResult,
  IntakeReviewVersionSelection,
  IntakePageReplacementConfirmation, IntakePageReplacementStatus, IntakePageReplacementSendResult,
} from './intake-contracts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const filingStatuses = new Set(['single', 'marriedFilingJointly', 'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse']);
const residenceStates = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
const codes = new Set(['INVALID_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN',
  'INTAKE_SELECTION_REQUIRED', 'INTAKE_CHANGED', 'REQUEST_KEY_REUSED', 'INTAKE_UNAVAILABLE', 'PREPARATION_QUOTE_CHANGED']);
const legacyMaximumResponseBytes = 65_536;

export class IntakeRequestError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, statusCode: number) {
    super('Intake request failed.');
    this.statusCode = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : 503;
    this.code = codes.has(code) ? code : fallback(this.statusCode);
  }
}

export type IntakeClient = {
  list(input: IntakeListInput, signal: AbortSignal): Promise<IntakeListResult>;
  admit(input: IntakeAdmissionInput, signal: AbortSignal): Promise<IntakeAdmission>;
  open(input: IntakeOpenInput, signal: AbortSignal): Promise<IntakeOpenResult>;
  read(input: { taxFilingCaseId: string }, signal: AbortSignal): Promise<IntakeResult>;
  createOrResume(input: { taxYear: 2026; requestId: string }, signal: AbortSignal): Promise<IntakeResult>;
  save(input: { taxFilingCaseId: string; expectedRevision: number; requestId: string; answers: IntakeAnswers;
    householdConfirmation?: HouseholdConfirmationInput }, signal: AbortSignal): Promise<IntakeResult>;
};

export type IntakeReviewClient = {
  read(input: IntakeReviewReadInput, signal: AbortSignal): Promise<IntakeReview>;
  send(input: IntakeReviewSendInput, signal: AbortSignal): Promise<IntakeReviewSendResult>;
  readFileSelection?: (intake: IntakeResult['intake'], signal: AbortSignal) => Promise<readonly string[] | 'checking' | null>;
  upgradeConfiguredVersions?: IntakeConfiguredVersionsUpgrade;
};
export type IntakeConfiguredVersionsUpgrade = (input: {
  taxFilingCaseId: string; expectedRevision: number; expectedSelectionId: string | null; requestId: string;
}, signal: AbortSignal) => Promise<IntakeResult & { selectionId: string }>;
type IntakeTransportOptions = { timeoutMilliseconds?: number; allowGuidedAnswers?: true };
type IntakeReviewTransportOptions = IntakeTransportOptions & (
  { mode?: 'local-rehearsal'; requireVersionSelection?: true }
  | { mode: 'ordinary'; requireVersionSelection?: never }
);
type SpouseIntakeOperation = 'issue-spouse-invitation' | 'spouse-invitation-status' | 'accept-spouse-invitation'
  | 'revoke-spouse-invitation' | 'read-spouse-intake' | 'save-spouse-intake';
type IntakeTransportOperation = IntakeOperation | 'review' | 'send-review' | 'upgrade-configured-versions'
  | 'read-replacement' | 'review-replacement' | 'send-replacement' | 'read-submission-receipt'
  | 'read-preparation-quote' | 'accept-preparation-quote' | 'read-ordinary-joint-readiness'
  | SpouseIntakeOperation;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => record(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const identifier = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const viewerId = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 256;
const revision = (value: unknown) => Number.isInteger(value) && typeof value === 'number' && value >= 0 && value <= 2_147_483_647;
const instant = (value: unknown) => typeof value === 'string' && value.length <= 40
  && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));

export function isIntakeUploadReceiptResult(value: unknown): value is IntakeUploadReceiptResult {
  return exact(value, ['viewerUserId', 'taxFilingCaseId', 'documentReceipt'])
    && viewerId(value.viewerUserId) && identifier(value.taxFilingCaseId)
    && isGuidedDocumentReceipts([value.documentReceipt]);
}

export function isIntakeAnswers(value: unknown, allowGuided: boolean): value is IntakeAnswers {
  const keys = ['filingStatus', 'residenceState', 'dependentCount'];
  if (allowGuided && record(value) && Object.hasOwn(value, 'guided')) {
    if (!isGuidedIntakeAnswers(value.guided)) return false;
    keys.push('guided');
  }
  return exact(value, keys)
    && (value.filingStatus === null || typeof value.filingStatus === 'string' && filingStatuses.has(value.filingStatus))
    && (value.residenceState === null || typeof value.residenceState === 'string' && residenceStates.has(value.residenceState))
    && (value.dependentCount === null || typeof value.dependentCount === 'number'
      && Number.isInteger(value.dependentCount) && value.dependentCount >= 0 && value.dependentCount <= 99);
}
function validResult(value: unknown, list: boolean, includeProgress: boolean, allowGuided = false): boolean {
  const resultKeys = list ? ['viewerUserId', 'drafts'] : ['viewerUserId', 'intake'];
  const documents = !list && allowGuided && record(value) && Object.hasOwn(value, 'documents');
  if (documents) resultKeys.push('documents');
  if (!exact(value, resultKeys)
    || !viewerId(value.viewerUserId)) return false;
  const keys = ['taxFilingCaseId', 'taxYear', 'revision', 'updatedAt'];
  if (!list) keys.push('answers');
  if (includeProgress) keys.push('answeredCount');
  const row = (entry: unknown) => {
    const rowKeys = [...keys];
    if (record(entry) && Object.hasOwn(entry, 'questionnaireMode')) {
      if ((!list && !allowGuided) || entry.questionnaireMode !== 'questions-only') return false;
      if (!list && (!record(entry.answers) || ![null, 'single', 'headOfHousehold'].includes(entry.answers.filingStatus as string | null)
        && !(entry.answers.filingStatus === 'marriedFilingJointly' && record(entry.answers.guided)
          && entry.answers.guided.questionnaireVersion === 3))) return false;
      rowKeys.push('questionnaireMode');
    }
    if (record(entry)) {
      for (const key of ['householdConfirmationEnabled', 'checkedDocumentsEnabled', 'ordinaryReviewEnabled']) {
        if (!Object.hasOwn(entry, key)) continue;
        if (list || !allowGuided || entry.questionnaireMode !== 'questions-only' || entry[key] !== true) return false;
        rowKeys.push(key);
      }
      if (entry.ordinaryReviewEnabled === true && (entry.checkedDocumentsEnabled !== true || !record(entry.answers)
        || !record(entry.answers.guided) || entry.answers.guided.questionnaireVersion !== 3)) return false;
    }
    if (!list && allowGuided && record(entry) && Object.hasOwn(entry, 'documentReceipts')) {
      if (!isGuidedDocumentReceipts(entry.documentReceipts)) return false;
      rowKeys.push('documentReceipts');
    }
    return exact(entry, rowKeys)
    && identifier(entry.taxFilingCaseId) && entry.taxYear === 2026 && revision(entry.revision)
    && instant(entry.updatedAt) && (list || isIntakeAnswers(entry.answers, allowGuided))
    && (!includeProgress || typeof entry.answeredCount === 'number'
      && Number.isInteger(entry.answeredCount) && entry.answeredCount >= 0 && entry.answeredCount <= 3);
  };
  if (!list) return row(value.intake) && (!documents || isIntakeDocumentSnapshot(value.documents,
    value as IntakeResult));
  return Array.isArray(value.drafts) && value.drafts.length <= 50 && value.drafts.every(row)
    && new Set(value.drafts.map(entry => entry.taxFilingCaseId)).size === value.drafts.length;
}
export function isIntakeListResult(value: unknown, includeProgress: boolean): value is IntakeListResult {
  return validResult(value, true, includeProgress);
}
function validOpenResult(value: unknown, allowGuided: boolean): value is IntakeOpenResult {
  if (!record(value)) return false;
  const { kind, ...projection } = value;
  if (kind === 'chooser') return validResult(projection, true, false);
  return kind === 'selected' && validResult(projection, false, false, allowGuided);
}
function unavailableDraft(value: unknown): value is Extract<IntakeAdmissionDraft, { kind: 'unavailable' }> {
  return exact(value, ['kind', 'code']) && value.kind === 'unavailable'
    && (value.code === 'FORBIDDEN' || value.code === 'INTAKE_CHANGED' || value.code === 'INTAKE_UNAVAILABLE');
}
function readAdmission(value: unknown, allowGuided: boolean): IntakeAdmission {
  try {
    if (exact(value, ['session', 'profile', 'draft'])) {
      const session = readAccountSessionStatus(value.session);
      if (session.state !== 'active' && session.state !== 'warning') {
        if (value.profile === null && value.draft === null) return { session, profile: null, draft: null };
      } else {
        const profile = readAccountProfile(value.profile);
        const keys = Object.keys(session) as (keyof typeof session)[];
        const { draft } = value;
        if (keys.every(key => session[key] === profile.session[key])
          && (draft === null || unavailableDraft(draft) || validOpenResult(draft, allowGuided) && draft.viewerUserId === profile.viewer.userId)) {
          return { session, profile, draft };
        }
      }
    }
  } catch {
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
}
function readOpenInput(input: IntakeOpenInput): IntakeOpenInput {
  if (record(input) && Object.keys(input).length === 0) return {};
  if (exact(input, ['preferredTaxFilingCaseId']) && identifier(input.preferredTaxFilingCaseId)) {
    return { preferredTaxFilingCaseId: input.preferredTaxFilingCaseId };
  }
  if (exact(input, ['exactTaxFilingCaseId']) && identifier(input.exactTaxFilingCaseId)) {
    return { exactTaxFilingCaseId: input.exactTaxFilingCaseId };
  }
  throw new IntakeRequestError('INVALID_REQUEST', 400);
}
function fallback(status: number) {
  return status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN'
    : status === 409 ? 'INTAKE_CHANGED'
      : status >= 400 && status < 500 ? 'INVALID_REQUEST' : 'INTAKE_UNAVAILABLE';
}
function aborted(parent: AbortSignal, signal: AbortSignal): never {
  if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  throw new IntakeRequestError('INTAKE_UNAVAILABLE', signal.aborted ? 503 : 502);
}
async function during<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

/** Shared JSON response reader for Intake data and exact document acknowledgements. */
async function requestIntakeJson(endpoint: string, body: string | undefined, parent: AbortSignal, timeout: number,
  maximumResponseBytes: number, expectedStatus?: number): Promise<unknown> {
  if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)]);
  let response: Response;
  let outgoing: Promise<Response> | undefined;
  try {
    outgoing = fetch(endpoint, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body, signal });
    response = await during(outgoing, signal);
  } catch {
    // An ignoring test/proxy transport may finish after cancellation. Release
    // its response without parsing or publishing late private material.
    void outgoing?.then(value => value.body?.cancel()).catch(() => {});
    if (signal.aborted) aborted(parent, signal);
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 503);
  }
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {});
    throw new IntakeRequestError(fallback(response.status), response.status);
  }
  if (response.redirected || response.ok && expectedStatus !== undefined && response.status !== expectedStatus
    || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumResponseBytes)) {
    void response.body.cancel().catch(() => {});
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  let value: unknown;
  try {
    while (true) {
      const chunk = await during(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumResponseBytes) throw new Error('Response limit exceeded.');
      chunks.push(chunk.value);
    }
    const joined = new Uint8Array(bytes); let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined));
  } catch {
    if (signal.aborted) aborted(parent, signal);
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (signal.aborted) aborted(parent, signal);
  if (!response.ok) {
    const code = record(value) && typeof value.code === 'string' && codes.has(value.code) ? value.code : fallback(response.status);
    throw new IntakeRequestError(code, response.status);
  }
  return value;
}

/** Both local adapters retain the same native cookies, bounds and cancellation. */
function createIntakeTransport(endpoint: string, options: IntakeTransportOptions) {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) throw new Error('A same-origin absolute intake path is required.');
  const timeout = options.timeoutMilliseconds ?? 15_000;
  const allowGuided = options.allowGuidedAnswers === true;
  const maximumResponseBytes = allowGuided ? guidedIntakeMaximumBytes : legacyMaximumResponseBytes;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw new Error('A bounded intake deadline is required.');
  async function request(operation: IntakeTransportOperation, input: object, parent: AbortSignal): Promise<unknown> {
    if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const body = JSON.stringify({ operation, input });
    if (allowGuided && new TextEncoder().encode(body).byteLength > guidedIntakeMaximumBytes) {
      throw new IntakeRequestError('INVALID_REQUEST', 400);
    }
    const value = await requestIntakeJson(endpoint, body, parent, timeout, maximumResponseBytes);
    if (!exact(value, ['data'])) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    return value.data;
  }
  return { request, allowGuided };
}
const spouseIntakeTransport = createIntakeTransport('/api/account/intake', { allowGuidedAnswers: true });

export function requestSpouseIntake(operation: SpouseIntakeOperation, input: object, signal: AbortSignal): Promise<unknown> {
  return spouseIntakeTransport.request(operation, input, signal);
}

/** Adapt only the spouse projection to the existing revision-safe question editor. */
export function createSpouseIntakeClient(caseId: string, viewer: SpouseIntakeViewer, selectedDraft = false): IntakeClient {
  let grant: { invitationId: string; spousePersonId: string } | undefined;
  const denied = () => new IntakeRequestError('FORBIDDEN', 403);
  const unsupported = async () => { throw denied(); };

  function readSection(data: unknown, expectedRevision?: number): IntakeResult {
    const hasChoice = selectedDraft && record(data) && Object.hasOwn(data, 'uploadChoice');
    if (!exact(data, ['viewer', 'taxFilingCaseId', 'spousePersonId', 'invitationId', 'revision', 'updatedAt', 'spouseIncome',
      ...(hasChoice ? ['uploadChoice'] : [])])
      || !exact(data.viewer, ['userId', 'sessionId'])
      || data.viewer.userId !== viewer.userId || data.viewer.sessionId !== viewer.sessionId
      || data.taxFilingCaseId !== caseId || !identifier(data.spousePersonId) || !identifier(data.invitationId)) throw denied();
    if (grant && (grant.invitationId !== data.invitationId || grant.spousePersonId !== data.spousePersonId)) throw denied();
    const { revision: savedRevision, updatedAt, spouseIncome, uploadChoice } = data;
    if (hasChoice && uploadChoice !== 'primary' && uploadChoice !== 'spouse' && uploadChoice !== 'unsure') throw denied();
    const choice = uploadChoice === 'primary' || uploadChoice === 'spouse' || uploadChoice === 'unsure' ? uploadChoice : undefined;
    if (typeof savedRevision !== 'number' || !revision(savedRevision) || typeof updatedAt !== 'string' || !instant(updatedAt)
      || expectedRevision !== undefined && savedRevision !== expectedRevision + 1
      || !isGuidedIntakeAnswers({ questionnaireVersion: 3, joint: { spouseId: data.spousePersonId, spouseIncome } })) {
      throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    }
    grant = { invitationId: data.invitationId, spousePersonId: data.spousePersonId };
    return { viewerUserId: viewer.userId, intake: {
      taxFilingCaseId: caseId, taxYear: 2026, revision: savedRevision, updatedAt,
      ...(choice === 'spouse' ? { spouseInvitationId: grant.invitationId } : {}),
      questionnaireMode: 'questions-only', answers: {
        filingStatus: 'marriedFilingJointly', residenceState: null, dependentCount: null,
        guided: { questionnaireVersion: 3, joint: { spouseId: grant.spousePersonId, agreement: 'yes',
          ...(choice ? { uploadChoice: choice } : {}), spouseIncome: spouseIncome as GuidedIncomeAnswers } },
      },
    } };
  }

  const read = async ({ taxFilingCaseId }: { taxFilingCaseId: string }, signal: AbortSignal) => {
    if (taxFilingCaseId !== caseId) throw denied();
    return readSection(await requestSpouseIntake('read-spouse-intake', { taxFilingCaseId }, signal));
  };

  return {
    list: unsupported, createOrResume: unsupported, admit: unsupported, read,
    async open(input, signal) {
      if (!input.exactTaxFilingCaseId) throw denied();
      return { kind: 'selected', ...await read({ taxFilingCaseId: input.exactTaxFilingCaseId }, signal) };
    },
    async save({ taxFilingCaseId, expectedRevision, requestId, answers, householdConfirmation }, signal) {
      const joint = answers.guided?.joint;
      if (selectedDraft || householdConfirmation || taxFilingCaseId !== caseId || !grant
        || joint?.spouseId !== grant.spousePersonId || !joint.spouseIncome) throw denied();
      return readSection(await requestSpouseIntake('save-spouse-intake', { taxFilingCaseId, expectedRevision, requestId,
        spousePersonId: grant.spousePersonId, expectedInvitationId: grant.invitationId, spouseIncome: joint.spouseIncome }, signal), expectedRevision);
    },
  };
}

function requireInput(valid: boolean) { if (!valid) throw new IntakeRequestError('INVALID_REQUEST', 400); }

export type IntakeFileRequestPreviewScope = Readonly<{ requestId: string; slotId: string }>;

/** The same cadence in Documents and Review, one read at a time per visible list. */
export function practiceFileStatusDelay(elapsedMs: number): number {
  if (elapsedMs < 8_000) return 1_000;
  if (elapsedMs < 30_000) return 2_500;
  if (elapsedMs < 60_000) return 5_000;
  return elapsedMs < 180_000 ? 10_000 : 30_000;
}

/** One read for the whole admitted list. The scanner alone schedules its work. */
export async function readPracticeFileStatus(input: {
  caseId: string; spouseInvitationId?: string;
}, signal: AbortSignal): Promise<unknown> {
  const spouse = record(input) && Object.hasOwn(input, 'spouseInvitationId');
  requireInput(exact(input, ['caseId', ...(spouse ? ['spouseInvitationId'] : [])])
    && identifier(input.caseId) && (!spouse || identifier(input.spouseInvitationId)));
  const endpoint = `/api/account/intake/documents?caseId=${input.caseId}`
    + (spouse ? `&spouseInvitationId=${input.spouseInvitationId}` : '');
  return requestIntakeJson(endpoint, undefined, signal, 15_000, guidedIntakeMaximumBytes, 200);
}

/** Reads only the current-authorized PNG derivative, never original upload bytes. */
export async function fetchIntakeDocumentPreview(input: {
  caseId: string; versionId: string; previewId: string; page: number; replacementRequestId?: string;
  spouseInvitationId?: string;
  fileRequest?: IntakeFileRequestPreviewScope;
}, parent: AbortSignal): Promise<Blob> {
  if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  const hasReplacement = record(input) && Object.hasOwn(input, 'replacementRequestId');
  const hasFileRequest = record(input) && Object.hasOwn(input, 'fileRequest');
  const hasSpouse = record(input) && Object.hasOwn(input, 'spouseInvitationId');
  const replacement = input?.replacementRequestId;
  const requested = input?.fileRequest;
  requireInput(exact(input, ['caseId', 'versionId', 'previewId', 'page', ...(hasReplacement ? ['replacementRequestId'] : []),
    ...(hasFileRequest ? ['fileRequest'] : []), ...(hasSpouse ? ['spouseInvitationId'] : [])])
    && (!hasSpouse || !hasFileRequest && replacement === undefined && identifier(input.spouseInvitationId))
    && (replacement === undefined || identifier(replacement))
    && (!hasFileRequest || replacement === undefined && exact(requested, ['requestId', 'slotId'])
      && identifier(requested.requestId) && identifier(requested.slotId))
    && identifier(input.caseId) && identifier(input.versionId) && identifier(input.previewId)
    && Number.isInteger(input.page) && input.page >= 1 && input.page <= 20);
  // These per-page limits match the server's documentSafetyPolicy.
  const maximumResponseBytes = 4 * 1024 * 1024;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
  let response: Response;
  let outgoing: Promise<Response> | undefined;
  try {
    const endpoint = `/api/account/intake/documents?caseId=${input.caseId}`
      + (hasSpouse ? `&spouseInvitationId=${input.spouseInvitationId}` : '')
      + (requested ? `&fileRequestId=${requested.requestId}` : replacement ? `&replacementRequestId=${replacement}` : '');
    const operation = requested ? { operation: 'preview-requested-file', slotId: requested.slotId }
      : replacement ? { operation: 'preview-replacement', replacementRequestId: replacement } : { operation: 'preview' };
    outgoing = fetch(endpoint, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { accept: 'image/png', 'content-type': 'application/json' },
      body: JSON.stringify({ ...operation, versionId: input.versionId, previewId: input.previewId, page: input.page }), signal,
    });
    response = await during(outgoing, signal);
  } catch {
    void outgoing?.then(value => value.body?.cancel()).catch(() => {});
    if (signal.aborted) aborted(parent, signal);
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 503);
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new IntakeRequestError(fallback(response.status), response.status);
  }
  if (response.redirected || response.status !== 200
    || !/^image\/png(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumResponseBytes)) {
    void response.body.cancel().catch(() => {});
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let joined: Uint8Array<ArrayBuffer>;
  try {
    while (true) {
      const chunk = await during(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumResponseBytes) throw new Error('Preview response limit exceeded.');
      chunks.push(chunk.value);
    }
    joined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (joined.byteLength < signature.length || signature.some((value, index) => joined[index] !== value)) {
      throw new Error('Invalid PNG preview.');
    }
  } catch {
    if (signal.aborted) aborted(parent, signal);
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (signal.aborted) aborted(parent, signal);
  return new Blob([joined], { type: 'image/png' });
}

/** Same-origin transport only. Native cookies identify the account. */
export function createIntakeClient(endpoint = '/api/account/intake', options: IntakeTransportOptions = {}): IntakeClient {
  const transport = createIntakeTransport(endpoint, options);
  const { allowGuided } = transport;
  async function request<T>(operation: IntakeOperation, input: object, signal: AbortSignal): Promise<T> {
    const data = await transport.request(operation, input, signal);
    if (operation === 'admit') return readAdmission(data, allowGuided) as T;
    const list = operation === 'list';
    const includeProgress = list && 'includeProgress' in input;
    if (!(operation === 'open' ? validOpenResult(data, allowGuided) : validResult(data, list, includeProgress, allowGuided))) {
      throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    }
    return data as T;
  }
  return {
    list: (input, signal) => {
      requireInput(input.includeProgress === undefined || input.includeProgress === true);
      return request('list', input.includeProgress === true ? { includeProgress: true } : {}, signal);
    },
    admit: (input, signal) => {
      const { expectedViewerUserId } = input;
      requireInput(expectedViewerUserId === undefined || viewerId(expectedViewerUserId));
      return request('admit', { open: readOpenInput(input.open), expectedViewerUserId }, signal);
    },
    open: (input, signal) => request('open', readOpenInput(input), signal),
    read: (input, signal) => { requireInput(identifier(input.taxFilingCaseId)); return request('read', { taxFilingCaseId: input.taxFilingCaseId }, signal); },
    createOrResume: (input, signal) => { requireInput(input.taxYear === 2026 && identifier(input.requestId));
      return request('create-or-resume', { taxYear: 2026, requestId: input.requestId }, signal); },
    save: (input, signal) => { requireInput(identifier(input.taxFilingCaseId) && identifier(input.requestId)
      && revision(input.expectedRevision) && isIntakeAnswers(input.answers, allowGuided)
      && (input.householdConfirmation === undefined || allowGuided && isHouseholdConfirmationInput(input.householdConfirmation)));
      const guided = allowGuided && input.answers.guided ? { ...input.answers.guided } : undefined;
      if (guided) delete guided.householdConfirmation;
      return request('save', { taxFilingCaseId: input.taxFilingCaseId, expectedRevision: input.expectedRevision,
        requestId: input.requestId, answers: { filingStatus: input.answers.filingStatus,
          residenceState: input.answers.residenceState, dependentCount: input.answers.dependentCount,
          ...(guided ? { guided } : {}) },
        ...(input.householdConfirmation ? { householdConfirmation: input.householdConfirmation } : {}) }, signal); },
  };
}

type RequestedFilesScope = Readonly<{ taxFilingCaseId: string; requestId: string }>;
type RequestedFileType = GuidedDocumentReceipt['contentType'];
type RequestedFileReceipt = GuidedDocumentReceipt['receipt'];
type RequestedFileUpload = Readonly<{ slotId: string; contentType: RequestedFileType; sizeBytes: number; sha256: string; fileData: string }>;
export type IntakeRequestedFileSlot = Readonly<{
  slotId: string;
  tag: 'business-income' | 'business-expenses' | 'supporting-document';
  allowedContentTypes: readonly RequestedFileType[];
  receipt: RequestedFileReceipt | null;
  safety: import('./intake-contracts').IntakeDocumentSafety | null;
}>;
export type IntakeRequestedFiles = RequestedFilesScope & Readonly<{
  viewerUserId: string;
  status: 'awaiting-files' | 'files-received';
  requestedFileCount: number;
  receivedFileCount: number;
  slots: readonly IntakeRequestedFileSlot[];
  instruction?: string;
}>;
type RequestedFileAcknowledgement = RequestedFilesScope & Readonly<{
  viewerUserId: string; slotId: string; receipt: RequestedFileReceipt;
}>;

const requestedFileTypes = new Set<unknown>(['application/pdf', 'image/jpeg', 'image/png']);
const requestedFileTags = new Set<unknown>(['business-income', 'business-expenses', 'supporting-document']);
const requestedFileSize = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)
  && value > 0 && value <= 256 * 1024;
const requestedFileDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function requestedFileReceipt(value: unknown): value is RequestedFileReceipt {
  return exact(value, ['documentId', 'versionId', 'sizeBytes', 'sha256', 'state'])
    && (identifier(value.documentId) || requestedFileDigest(value.documentId)) && identifier(value.versionId)
    && requestedFileSize(value.sizeBytes) && requestedFileDigest(value.sha256) && value.state === 'received';
}

function requestedFileSlot(value: unknown): value is IntakeRequestedFileSlot {
  if (!exact(value, ['slotId', 'tag', 'allowedContentTypes', 'receipt', 'safety']) || !identifier(value.slotId)
    || !requestedFileTags.has(value.tag) || !Array.isArray(value.allowedContentTypes)
    || value.allowedContentTypes.length < 1 || value.allowedContentTypes.length > requestedFileTypes.size
    || !value.allowedContentTypes.every(type => requestedFileTypes.has(type))
    || new Set(value.allowedContentTypes).size !== value.allowedContentTypes.length) return false;
  if (value.receipt === null) return value.safety === null;
  return requestedFileReceipt(value.receipt) && (value.safety === null
    || isIntakeDocumentSafety([value.safety], [{ versionId: value.receipt.versionId, receipt: value.receipt }]));
}

/** The native file-request route owns current admission and the immutable slot receipt. */
export function createIntakeRequestedFilesClient() {
  async function request(scope: RequestedFilesScope, signal: AbortSignal, operation?: object) {
    const { taxFilingCaseId, requestId } = scope;
    requireInput(identifier(taxFilingCaseId) && identifier(requestId));
    const endpoint = `/api/account/intake/documents?caseId=${taxFilingCaseId}&fileRequestId=${requestId}`;
    return requestIntakeJson(endpoint, operation ? JSON.stringify(operation) : undefined, signal, 15_000, legacyMaximumResponseBytes);
  }
  function sameRequest(value: Record<string, unknown>, scope: RequestedFilesScope) {
    return viewerId(value.viewerUserId) && value.taxFilingCaseId === scope.taxFilingCaseId && value.requestId === scope.requestId;
  }
  async function write(scope: RequestedFilesScope, slotId: string, operation: object, signal: AbortSignal) {
    requireInput(identifier(slotId));
    const value = await request(scope, signal, operation);
    if (!exact(value, ['viewerUserId', 'taxFilingCaseId', 'requestId', 'slotId', 'receipt']) || !sameRequest(value, scope)
      || value.slotId !== slotId || !requestedFileReceipt(value.receipt)) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    return value as RequestedFileAcknowledgement;
  }
  return {
    async read(scope: RequestedFilesScope, signal: AbortSignal): Promise<IntakeRequestedFiles> {
      const value = await request(scope, signal);
      const hasInstruction = record(value) && Object.hasOwn(value, 'instruction');
      if (!exact(value, ['viewerUserId', 'taxFilingCaseId', 'requestId', 'status', 'requestedFileCount', 'receivedFileCount', 'slots',
        ...(hasInstruction ? ['instruction'] : [])])
        || hasInstruction && (typeof value.instruction !== 'string' || !value.instruction.length
          || value.instruction !== value.instruction.trim() || new TextEncoder().encode(value.instruction).byteLength > 240
          || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.instruction))
        || !sameRequest(value, scope) || !Array.isArray(value.slots) || !value.slots.length || value.slots.length > 4
        || !value.slots.every(requestedFileSlot) || new Set(value.slots.map(slot => slot.slotId)).size !== value.slots.length) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      const received = value.slots.filter(slot => slot.receipt !== null).length;
      if (value.requestedFileCount !== value.slots.length || value.receivedFileCount !== received
        || value.status !== (received === value.slots.length ? 'files-received' : 'awaiting-files')) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      return value as IntakeRequestedFiles;
    },
    async upload(scope: RequestedFilesScope, file: RequestedFileUpload, signal: AbortSignal) {
      const { slotId, contentType, sizeBytes, sha256, fileData } = file;
      requireInput(requestedFileTypes.has(contentType) && requestedFileSize(sizeBytes) && requestedFileDigest(sha256)
        && typeof fileData === 'string' && fileData.length === 4 * Math.ceil(sizeBytes / 3));
      const received = await write(scope, slotId, { operation: 'upload-requested-file', slotId, contentType, sizeBytes, sha256, fileData }, signal);
      if (received.receipt.sha256 !== sha256 || received.receipt.sizeBytes !== sizeBytes) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      return received;
    },
    retry(scope: RequestedFilesScope, slotId: string, signal: AbortSignal) {
      return write(scope, slotId, { operation: 'retry-requested-file', slotId }, signal);
    },
  };
}

const reviewText = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value);

function validSelectedVersions(ids: unknown): ids is readonly string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= guidedIntakeMaximumReceipts
    && ids.every(identifier) && new Set(ids).size === ids.length;
}

function validConfirmation(value: unknown): value is IntakeReviewConfirmation {
  return exact(value, ['id', 'requestId', 'taxFilingCaseId', 'revision', 'reviewToken', 'sentAt', 'mode', 'caseStatus'])
    && identifier(value.id) && identifier(value.requestId) && identifier(value.taxFilingCaseId)
    && revision(value.revision) && reviewText(value.reviewToken) && instant(value.sentAt)
    && ((value.mode === 'local-rehearsal' || value.mode === 'ordinary') && value.caseStatus === 'DRAFT'
      || value.mode === 'ordinary' && value.caseStatus === 'READY_FOR_STAFF');
}

export type IntakeSubmissionReceipt = Readonly<{
  viewerUserId: string;
  confirmation: Pick<IntakeReviewConfirmation, 'id' | 'taxFilingCaseId' | 'revision' | 'sentAt'> & { mode?: 'ordinary' };
  receivedFileCount: number;
}>;

export async function readIntakeSubmissionReceipt({ taxFilingCaseId, submissionId }: {
  taxFilingCaseId: string; submissionId: string;
}, signal: AbortSignal): Promise<IntakeSubmissionReceipt> {
  requireInput(identifier(taxFilingCaseId) && identifier(submissionId));
  const transport = createIntakeTransport('/api/account/intake', {});
  const value = await transport.request('read-submission-receipt', { taxFilingCaseId, submissionId }, signal);
  if (!exact(value, ['viewerUserId', 'confirmation', 'receivedFileCount']) || !viewerId(value.viewerUserId)) {
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  const hasMode = record(value.confirmation) && Object.hasOwn(value.confirmation, 'mode');
  if (!exact(value.confirmation, ['id', 'taxFilingCaseId', 'revision', 'sentAt', ...(hasMode ? ['mode'] : [])])
    || hasMode && value.confirmation.mode !== 'ordinary'
    || value.confirmation.taxFilingCaseId !== taxFilingCaseId || value.confirmation.id !== submissionId
    || typeof value.confirmation.revision !== 'number' || !revision(value.confirmation.revision)
    || typeof value.confirmation.sentAt !== 'string' || !instant(value.confirmation.sentAt)
    || typeof value.receivedFileCount !== 'number'
    || !Number.isInteger(value.receivedFileCount) || value.receivedFileCount < 0
    || value.receivedFileCount > guidedIntakeMaximumReceipts) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  return { viewerUserId: value.viewerUserId, receivedFileCount: value.receivedFileCount,
    confirmation: { id: submissionId, taxFilingCaseId, revision: value.confirmation.revision, sentAt: value.confirmation.sentAt,
      ...(hasMode ? { mode: 'ordinary' } : {}) } };
}

/** Case evidence for one saved draft. Review separately verifies the current files. */
export async function readOrdinaryJointReadiness(
  { taxFilingCaseId, revision: expectedRevision }: Pick<IntakeResult['intake'], 'taxFilingCaseId' | 'revision'>,
  expectedViewerUserId: string, signal: AbortSignal,
): Promise<boolean> {
  requireInput(identifier(taxFilingCaseId) && revision(expectedRevision) && viewerId(expectedViewerUserId));
  const transport = createIntakeTransport('/api/account/intake', {});
  const data = await transport.request('read-ordinary-joint-readiness', { taxFilingCaseId }, signal);
  if (data === null) return false;
  if (!exact(data, ['viewerUserId', 'taxFilingCaseId', 'revision', 'ready']) || data.viewerUserId !== expectedViewerUserId
    || data.taxFilingCaseId !== taxFilingCaseId || !revision(data.revision) || typeof data.ready !== 'boolean') {
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  return data.revision === expectedRevision && data.ready;
}

function isPreparationQuoteReference(value: unknown): value is PreparationQuoteReference {
  return exact(value, ['quoteId', 'revision', 'amountCents', 'currency', 'termsId', 'termsSha256'])
    && identifier(value.quoteId) && revision(value.revision) && value.revision !== 0
    && typeof value.amountCents === 'number' && Number.isSafeInteger(value.amountCents) && value.amountCents > 0
    && value.currency === 'USD' && identifier(value.termsId)
    && typeof value.termsSha256 === 'string' && /^[0-9a-f]{64}$/.test(value.termsSha256);
}

export type IntakePreparationOffer = Readonly<{
  reference: PreparationQuoteReference;
  state: 'approved' | 'accepted';
  termsText: string;
}>;
export type IntakePreparationAcceptance = Readonly<{
  eventId: string;
  kind: 'acceptance';
  quoteRevision: number;
  recordedAt: string;
}>;

export function createIntakePreparationQuoteClient(
  { confirmation: { taxFilingCaseId, id: submissionId, mode }, viewerUserId }: IntakeSubmissionReceipt,
  { userId, sessionId }: AccountProfile['viewer'],
) {
  requireInput(identifier(taxFilingCaseId) && identifier(submissionId)
    && viewerId(userId) && userId.trim() === userId && viewerId(sessionId) && sessionId.trim() === sessionId);
  if (mode !== 'ordinary' || viewerUserId !== userId) throw new IntakeRequestError('FORBIDDEN', 403);
  const scope = { taxFilingCaseId, submissionId, expectedViewerUserId: userId, expectedViewerSessionId: sessionId };
  const { request } = createIntakeTransport('/api/account/intake', { allowGuidedAnswers: true });
  return {
    async read(signal: AbortSignal): Promise<IntakePreparationOffer | null> {
      const data = await request('read-preparation-quote', scope, signal);
      if (data === null) return null;
      // An assigned founder's direct offer is its own price authority.
      if (!exact(data, ['reference', 'state', 'termsText', 'approvalId']) || !identifier(data.approvalId)
        || (data.state !== 'approved' && data.state !== 'accepted') || !isPreparationQuoteReference(data.reference)
        || typeof data.termsText !== 'string' || !data.termsText.trim() || !data.termsText.isWellFormed()
        || data.termsText.includes('\0')) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      return { reference: data.reference, state: data.state, termsText: data.termsText };
    },
    async accept({ quote, requestId, confirmed }: Readonly<{
      quote: PreparationQuoteReference; requestId: string; confirmed: true;
    }>, signal: AbortSignal): Promise<IntakePreparationAcceptance> {
      requireInput(isPreparationQuoteReference(quote) && identifier(requestId) && confirmed === true);
      const quoteRevision = quote.revision;
      const data = await request('accept-preparation-quote', { ...scope, quote, requestId, confirmed }, signal);
      if (!exact(data, ['eventId', 'kind', 'quoteRevision', 'recordedAt']) || !identifier(data.eventId)
        || data.kind !== 'acceptance' || data.quoteRevision !== quoteRevision
        || typeof data.recordedAt !== 'string' || !instant(data.recordedAt)) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      return { eventId: data.eventId, kind: data.kind, quoteRevision, recordedAt: data.recordedAt };
    },
  };
}

export type IntakePreparationOfferState = Readonly<{
  offer: IntakePreparationOffer | null;
  working: 'read' | 'accept' | null;
  feedback: 'changed' | 'unavailable' | 'uncertain' | null;
}>;
const hiddenPreparationOffer: IntakePreparationOfferState = Object.freeze({ offer: null, working: null, feedback: null });

/** The saved receipt owns the lifetime of this private offer and its acceptance retry. */
export function createIntakePreparationOfferController(
  client: ReturnType<typeof createIntakePreparationQuoteClient>, isCurrent: () => boolean,
) {
  let state = hiddenPreparationOffer;
  let pending: AbortController | null = null;
  let intent: Parameters<typeof client.accept>[0] | null = null;
  const listeners = new Set<() => void>();
  function update(changes: Partial<IntakePreparationOfferState>) {
    state = { ...state, ...changes };
    for (const listener of listeners) listener();
  }

  async function run(work: 'read' | 'accept', action: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
    if (pending || !isCurrent()) return;
    const previouslyVisible = Boolean(state.offer || state.feedback);
    const request = new AbortController();
    pending = request;
    const current = () => pending === request && !request.signal.aborted && isCurrent();
    update({ working: work, ...(work === 'accept' ? { feedback: null } : {}) });
    try { await action(request.signal, current); }
    catch (error) {
      if (!current()) return;
      const statusCode = error instanceof IntakeRequestError ? error.statusCode : undefined;
      if (statusCode === 401 || statusCode === 403 || statusCode === 404) {
        intent = null;
        update({ offer: null, feedback: null });
      } else if (statusCode === 409 || work === 'read') {
        intent = null;
        update({ offer: null, feedback: previouslyVisible ? statusCode === 409 ? 'changed' : 'unavailable' : null });
      } else {
        update({ feedback: 'uncertain' });
      }
    } finally {
      if (current()) update({ working: null });
      if (pending === request) pending = null;
    }
  }

  const read = () => run('read', async (signal, current) => {
    const offer = await client.read(signal);
    if (!current()) return;
    intent = null;
    update({ offer, feedback: null });
  });

  function accept() {
    const offer = state.offer;
    if (!offer || offer.state !== 'approved') return;
    return run('accept', async (signal, current) => {
      const command = intent ?? Object.freeze({ quote: Object.freeze({ ...offer.reference }), requestId: crypto.randomUUID(), confirmed: true as const });
      intent = command;
      await client.accept(command, signal);
      if (!current()) return;
      intent = null;
      update({ offer: { ...offer, state: 'accepted' }, feedback: null });
    });
  }

  return {
    read, accept,
    getSnapshot: () => state,
    getServerSnapshot: () => hiddenPreparationOffer,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    conceal() {
      const request = pending;
      pending = null;
      request?.abort();
      intent = null;
      update(hiddenPreparationOffer);
    },
  };
}

export function isIntakeReviewVersionSelection(value: unknown): value is IntakeReviewVersionSelection {
  if (!exact(value, ['id', 'ruleSetVersionId', 'taxSlayerMappingVersionId', 'ruleKey', 'ruleVersion',
    'questionnaireVersion', 'mappingKey', 'mappingVersion']) || !identifier(value.id) || !identifier(value.ruleSetVersionId)
    || !reviewText(value.ruleKey) || !revision(value.ruleVersion) || value.ruleVersion === 0
    || ![1, 2, 3].includes(value.questionnaireVersion as number)) return false;
  return value.taxSlayerMappingVersionId === null
    ? value.mappingKey === null && value.mappingVersion === null
    : identifier(value.taxSlayerMappingVersionId) && reviewText(value.mappingKey)
      && revision(value.mappingVersion) && value.mappingVersion !== 0;
}

function validReview(value: unknown): value is IntakeReview {
  const keys = ['viewerUserId', 'taxFilingCaseId', 'taxYear', 'revision', 'answers', 'reviewToken',
    'checklistVersion', 'files', 'requirements', 'questions', 'gates', 'confirmation'];
  if (record(value) && Object.hasOwn(value, 'draftFilesHash')) {
    if (typeof value.draftFilesHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.draftFilesHash)) return false;
    keys.push('draftFilesHash');
  }
  if (record(value) && Object.hasOwn(value, 'versionSelection')) {
    if (!isIntakeReviewVersionSelection(value.versionSelection)) return false;
    keys.push('versionSelection');
  }
  if (!exact(value, keys)
    || !viewerId(value.viewerUserId) || !identifier(value.taxFilingCaseId) || value.taxYear !== 2026
    || !revision(value.revision) || !isIntakeAnswers(value.answers, true) || !reviewText(value.reviewToken)
    || !isGuidedDocumentReceipts(value.files)) return false;
  const version = guidedQuestionnaireVersion(value.answers.guided);
  const ordinary = value.checklistVersion === 'guided-office-v3';
  const selection = value.versionSelection as IntakeReviewVersionSelection | undefined;
  if (ordinary) {
    if (version !== 3 || selection?.taxSlayerMappingVersionId !== null || !value.draftFilesHash || value.files.length === 0) return false;
  } else if (value.checklistVersion !== `guided-local-v${version}`) return false;
  if (selection && selection.questionnaireVersion !== version) return false;
  if (!isGuidedIntakeReviewFacts({ checklistVersion: value.checklistVersion, requirements: value.requirements,
    questions: value.questions, gates: value.gates }, value.files)) return false;
  return value.confirmation === null || validConfirmation(value.confirmation)
    && value.confirmation.taxFilingCaseId === value.taxFilingCaseId
    && value.confirmation.mode === (ordinary ? 'ordinary' : 'local-rehearsal')
    && value.confirmation.revision <= (value.revision as number);
}

/** Reused by the read-only Staff consumer; native Staff admission remains independent. */
export function isIntakeReview(value: unknown): value is IntakeReview { return validReview(value); }

/** Each admitted Review flow keeps its own receipt mode and version selection rules. */
export function createIntakeReviewClient(endpoint = '/api/account/intake', options: IntakeReviewTransportOptions = {}): IntakeReviewClient {
  const transport = createIntakeTransport(endpoint, options);
  const mode = options.mode ?? 'local-rehearsal';
  const ordinary = mode === 'ordinary';
  function requireLocalInput(valid: boolean) { requireInput(transport.allowGuided && valid); }
  return {
    ...(options.requireVersionSelection === true ? { upgradeConfiguredVersions: (input: Parameters<IntakeConfiguredVersionsUpgrade>[0], signal: AbortSignal) => {
      requireLocalInput(identifier(input.taxFilingCaseId) && revision(input.expectedRevision)
        && (input.expectedSelectionId === null || identifier(input.expectedSelectionId)) && identifier(input.requestId));
      const intent = { taxFilingCaseId: input.taxFilingCaseId, expectedRevision: input.expectedRevision,
        expectedSelectionId: input.expectedSelectionId, requestId: input.requestId };
      return transport.request('upgrade-configured-versions', intent, signal).then(value => {
        if (!exact(value, ['viewerUserId', 'intake', 'selection'])
          || !validResult({ viewerUserId: value.viewerUserId, intake: value.intake }, false, false, true)
          || !record(value.intake) || value.intake.taxFilingCaseId !== intent.taxFilingCaseId
          || !exact(value.selection, ['id', 'taxFilingCaseId', 'sequence', 'previousSelectionId', 'ruleSetVersionId',
            'taxSlayerMappingVersionId', 'answerRevision', 'snapshot', 'createdAt', 'mode'])
          || !identifier(value.selection.id) || value.selection.taxFilingCaseId !== intent.taxFilingCaseId
          || !revision(value.selection.sequence) || value.selection.sequence === 0
          || value.selection.previousSelectionId !== null && !identifier(value.selection.previousSelectionId)
          || !identifier(value.selection.ruleSetVersionId)
          || value.selection.taxSlayerMappingVersionId !== null && !identifier(value.selection.taxSlayerMappingVersionId)
          || !revision(value.selection.answerRevision) || (value.selection.answerRevision as number) > (value.intake.revision as number)
          || !instant(value.selection.createdAt) || value.selection.mode !== 'local-rehearsal'
          || !exact(value.selection.snapshot, ['intake', 'ruleSetVersion', 'taxSlayerMappingVersion'])) {
          throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
        }
        // Definitions are server-owned. This consumer keeps only the selected
        // reference and the acknowledged intake, never executes a rule payload.
        return { viewerUserId: value.viewerUserId as string, intake: value.intake as unknown as IntakeResult['intake'],
          selectionId: value.selection.id };
      });
    } } : {}),
    read(input, signal) {
      requireLocalInput(identifier(input.taxFilingCaseId)
        && (input.selectedVersionIds === undefined ? !ordinary : validSelectedVersions(input.selectedVersionIds)));
      const taxFilingCaseId = input.taxFilingCaseId;
      const ids = input.selectedVersionIds && [...input.selectedVersionIds];
      return transport.request('review', { taxFilingCaseId, ...(ids && { selectedVersionIds: ids }) }, signal).then(value => {
        if (!validReview(value) || value.taxFilingCaseId !== taxFilingCaseId
          || (value.checklistVersion === 'guided-office-v3') !== ordinary
          || Boolean(value.draftFilesHash) !== Boolean(ids)
          || ids && (value.files.length !== ids.length || value.files.some((file, index) => file.versionId !== ids[index]))
          || options.requireVersionSelection === true && !value.versionSelection) {
          throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
        }
        return value;
      });
    },
    send(input, signal) {
      requireLocalInput(identifier(input.taxFilingCaseId) && identifier(input.requestId)
        && revision(input.expectedRevision) && reviewText(input.reviewToken) && input.confirmed === true
        && (input.selectedVersionIds === undefined ? !ordinary : validSelectedVersions(input.selectedVersionIds)));
      const intent = { taxFilingCaseId: input.taxFilingCaseId, expectedRevision: input.expectedRevision,
        reviewToken: input.reviewToken, requestId: input.requestId, confirmed: true as const,
        ...(input.selectedVersionIds && { selectedVersionIds: [...input.selectedVersionIds] }) };
      return transport.request('send-review', intent, signal).then(value => {
        if (!exact(value, ['viewerUserId', 'confirmation']) || !viewerId(value.viewerUserId)
          || !validConfirmation(value.confirmation) || value.confirmation.taxFilingCaseId !== intent.taxFilingCaseId
          || value.confirmation.mode !== mode
          || value.confirmation.revision !== intent.expectedRevision || value.confirmation.reviewToken !== intent.reviewToken
          || value.confirmation.requestId !== intent.requestId) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
        return value as IntakeReviewSendResult;
      });
    },
  };
}

export type IntakeReplacementScope = Readonly<{ taxFilingCaseId: string; replacementRequestId: string }>;
export type IntakeReplacementReadInput = Readonly<{ taxFilingCaseId: string; replacementRequestId?: string }>;
export type IntakeReplacementReview = Readonly<Omit<IntakeReview, 'confirmation'> & {
  replacementRequestId: string; confirmation: null;
}>;
export type IntakeReplacementSendInput = IntakeReplacementScope & Readonly<{
  expectedRevision: number; reviewToken: string; requestId: string; confirmed: true;
}>;
/** The existing file serializer supplies bytes and digest. Only the requested
 * primary W-2 slot is accepted; the server still verifies bytes and authority. */
export type IntakeReplacementUploadInput = Readonly<{
  requestId: string; kind: 'w2'; owner: 'primary'; caption: null; formNumber: number;
  part: GuidedDocumentPart; source: Readonly<{ type: 'employer'; id: string; record: 'w2' }>;
  replacesVersionId: string; contentType: GuidedDocumentReceipt['contentType'];
  sizeBytes: number; sha256: string; fileData: string;
}>;
export type IntakeReplacementUploadResult = Readonly<{
  replacementRequestId: string; receipt: GuidedDocumentReceipt['receipt'];
  receiptAcknowledgement: IntakeUploadReceiptResult;
}>;
export type IntakeReplacementClient = {
  read(input: IntakeReplacementReadInput, signal: AbortSignal): Promise<IntakePageReplacementStatus>;
  review(scope: IntakeReplacementScope, signal: AbortSignal): Promise<IntakeReplacementReview>;
  send(input: IntakeReplacementSendInput, signal: AbortSignal): Promise<IntakePageReplacementSendResult>;
  upload(scope: IntakeReplacementScope, file: IntakeReplacementUploadInput, signal: AbortSignal): Promise<IntakeReplacementUploadResult>;
  retry(scope: IntakeReplacementScope, requestId: string, signal: AbortSignal): Promise<IntakeReplacementUploadResult>;
  preview(scope: IntakeReplacementScope, versionId: string, previewId: string, page: number, signal: AbortSignal): Promise<Blob>;
};

const replacementToken = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function validReplacementScope(value: unknown): value is IntakeReplacementScope {
  return exact(value, ['taxFilingCaseId', 'replacementRequestId'])
    && identifier(value.taxFilingCaseId) && identifier(value.replacementRequestId);
}
function validReplacementConfirmation(value: unknown): value is IntakePageReplacementConfirmation {
  return record(value) && value.caseStatus === 'PREP_IN_PROGRESS'
    && validConfirmation({ ...value, caseStatus: 'DRAFT' })
    && (value.revision as number) > 0 && replacementToken(value.reviewToken);
}
function primaryReplacementFile(value: unknown): value is GuidedDocumentReceipt {
  if (!isGuidedDocumentReceipts([value]) || !record(value)) return false;
  return value.kind === 'w2' && value.owner === 'primary' && value.uploadedBy === 'primary'
    && exact(value.source, ['type', 'id', 'record']) && value.source.type === 'employer'
    && value.source.record === 'w2' && identifier(value.source.id) && value.caption === null;
}
function validReplacementReview(value: unknown): value is IntakeReview {
  if (!validReview(value)) return false;
  if (value.checklistVersion !== 'guided-office-v3') return true;
  const [file] = value.files;
  const employers = value.answers.guided?.employers;
  return value.answers.filingStatus === 'marriedFilingJointly' && value.answers.residenceState === 'TX'
    && value.files.length === 1 && primaryReplacementFile(file) && file.formNumber === 1 && file.part === 'whole'
    && employers?.length === 1 && file.source?.id === employers[0].id;
}

function validReplacementStatus(value: unknown): value is IntakePageReplacementStatus {
  if (!exact(value, ['viewerUserId', 'taxFilingCaseId', 'replacementRequestId', 'submissionId', 'sourceId',
    'formNumber', 'part', 'pageDocumentVersionId', 'documentId', 'instruction', 'requestedAt', 'status',
    'replacementFile', 'safety', 'confirmation']) || !viewerId(value.viewerUserId)
    || !identifier(value.taxFilingCaseId) || !identifier(value.replacementRequestId) || !identifier(value.submissionId)
    || !identifier(value.sourceId) || !isGuidedW2FormNumber(value.formNumber) || !isGuidedDocumentPart(value.part)
    || !identifier(value.pageDocumentVersionId) || !(identifier(value.documentId) || replacementToken(value.documentId))
    || typeof value.instruction !== 'string' || !value.instruction.trim() || !instant(value.requestedAt)) return false;
  if (value.status === 'requested') return value.replacementFile === null && value.safety === null && value.confirmation === null;
  const file = value.replacementFile;
  if (!['received', 'sent'].includes(value.status as string) || !primaryReplacementFile(file)
    || file.versionId === value.pageDocumentVersionId || file.receipt.documentId !== value.documentId
    || file.formNumber !== value.formNumber || file.part !== value.part || file.source?.id !== value.sourceId
    || !isIntakeDocumentSafety([value.safety], [file]) || !record(value.safety) || value.safety.current !== true) return false;
  if (value.status === 'received') return value.confirmation === null;
  return value.safety.status === 'safe' && record(value.safety.preview) && value.safety.preview.pageCount === 1
    && validReplacementConfirmation(value.confirmation) && value.confirmation.taxFilingCaseId === value.taxFilingCaseId
    && (value.confirmation.mode !== 'ordinary' || file.formNumber === 1 && file.part === 'whole');
}
function validReplacementUpload(value: unknown): value is IntakeReplacementUploadInput {
  if (!exact(value, ['requestId', 'kind', 'owner', 'caption', 'formNumber', 'part', 'source', 'replacesVersionId',
    'contentType', 'sizeBytes', 'sha256', 'fileData']) || !identifier(value.requestId) || value.kind !== 'w2'
    || value.owner !== 'primary' || value.caption !== null || !isGuidedW2FormNumber(value.formNumber)
    || !isGuidedDocumentPart(value.part) || !identifier(value.replacesVersionId)
    || !exact(value.source, ['type', 'id', 'record']) || value.source.type !== 'employer'
    || value.source.record !== 'w2' || !identifier(value.source.id)
    || !['application/pdf', 'image/jpeg', 'image/png'].includes(value.contentType as string)
    || value.contentType === 'application/pdf' && value.part !== 'whole'
    || !Number.isSafeInteger(value.sizeBytes) || (value.sizeBytes as number) < 1
    || (value.sizeBytes as number) > guidedIntakeMaximumBytes || !replacementToken(value.sha256)
    || typeof value.fileData !== 'string' || value.fileData.length !== Math.ceil((value.sizeBytes as number) / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.fileData)) return false;
  // Reject an inconsistent serialized size before sending private bytes. The
  // owning storage parser verifies the digest, canonical base64 and signature.
  const padding = value.fileData.endsWith('==') ? 2 : value.fileData.endsWith('=') ? 1 : 0;
  return value.fileData.length / 4 * 3 - padding === value.sizeBytes;
}
function sameReceipt(first: GuidedDocumentReceipt['receipt'], second: unknown): boolean {
  return exact(second, ['documentId', 'versionId', 'sizeBytes', 'sha256', 'state'])
    && second.documentId === first.documentId && second.versionId === first.versionId
    && second.sizeBytes === first.sizeBytes && second.sha256 === first.sha256 && second.state === first.state;
}
function readReplacementUpload(value: unknown, scope: IntakeReplacementScope,
  input?: IntakeReplacementUploadInput): IntakeReplacementUploadResult {
  if (!exact(value, ['replacementRequestId', 'receipt', 'receiptAcknowledgement'])
    || value.replacementRequestId !== scope.replacementRequestId || !isIntakeUploadReceiptResult(value.receiptAcknowledgement)
    || value.receiptAcknowledgement.taxFilingCaseId !== scope.taxFilingCaseId
    || !primaryReplacementFile(value.receiptAcknowledgement.documentReceipt)
    || !sameReceipt(value.receiptAcknowledgement.documentReceipt.receipt, value.receipt)) {
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  const file = value.receiptAcknowledgement.documentReceipt;
  if (input && (file.versionId === input.replacesVersionId || file.formNumber !== input.formNumber || file.part !== input.part
    || file.source?.id !== input.source.id || file.contentType !== input.contentType
    || file.receipt.sha256 !== input.sha256 || file.receipt.sizeBytes !== input.sizeBytes)) {
    throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
  }
  return value as IntakeReplacementUploadResult;
}

/** This separate Client port never opens ordinary Intake editing or chooses
 * replacement pages. Native cookies and the owning request decide authority. */
export function createIntakeReplacementClient(endpoint = '/api/account/intake',
  options: Pick<IntakeTransportOptions, 'timeoutMilliseconds'> = {}): IntakeReplacementClient {
  const transport = createIntakeTransport(endpoint, { ...options, allowGuidedAnswers: true });
  const timeout = options.timeoutMilliseconds ?? 15_000;
  const documentRequest = async (scope: IntakeReplacementScope, input: object, signal: AbortSignal) => {
    requireInput(validReplacementScope(scope));
    const body = JSON.stringify(input);
    requireInput(new TextEncoder().encode(body).byteLength <= 360_000);
    return requestIntakeJson(`/api/account/intake/documents?caseId=${scope.taxFilingCaseId}`
      + `&replacementRequestId=${scope.replacementRequestId}`, body, signal, timeout, guidedIntakeMaximumBytes);
  };
  return {
    async read(input, signal) {
      const hasRequest = record(input) && Object.hasOwn(input, 'replacementRequestId');
      const explicit = record(input) && input.replacementRequestId !== undefined;
      requireInput(exact(input, ['taxFilingCaseId', ...(hasRequest ? ['replacementRequestId'] : [])])
        && identifier(input.taxFilingCaseId) && (!explicit || identifier(input.replacementRequestId)));
      const intent = { taxFilingCaseId: input.taxFilingCaseId,
        ...(explicit ? { replacementRequestId: input.replacementRequestId } : {}) };
      const value = await transport.request('read-replacement', intent, signal);
      if (!validReplacementStatus(value) || value.taxFilingCaseId !== intent.taxFilingCaseId
        || explicit && value.replacementRequestId !== intent.replacementRequestId) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      return value;
    },
    async review(scope, signal) {
      requireInput(validReplacementScope(scope));
      const intent = { ...scope };
      const value = await transport.request('review-replacement', intent, signal);
      if (!record(value) || value.replacementRequestId !== intent.replacementRequestId) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      const { replacementRequestId, ...review } = value;
      if (!validReplacementReview(review)
        || review.taxFilingCaseId !== intent.taxFilingCaseId || review.confirmation !== null
        || review.revision < 1 || !replacementToken(review.reviewToken)) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      return { ...review, confirmation: null, replacementRequestId: replacementRequestId as string };
    },
    async send(input, signal) {
      requireInput(exact(input, ['taxFilingCaseId', 'replacementRequestId', 'expectedRevision', 'reviewToken', 'requestId', 'confirmed'])
        && identifier(input.taxFilingCaseId) && identifier(input.replacementRequestId) && identifier(input.requestId)
        && revision(input.expectedRevision) && input.expectedRevision > 0 && replacementToken(input.reviewToken) && input.confirmed === true);
      const intent = { ...input };
      const value = await transport.request('send-replacement', intent, signal);
      if (!exact(value, ['viewerUserId', 'replacementRequestId', 'confirmation']) || !viewerId(value.viewerUserId)
        || value.replacementRequestId !== intent.replacementRequestId || !validReplacementConfirmation(value.confirmation)
        || value.confirmation.taxFilingCaseId !== intent.taxFilingCaseId || value.confirmation.revision !== intent.expectedRevision
        || value.confirmation.reviewToken !== intent.reviewToken || value.confirmation.requestId !== intent.requestId) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      return value as IntakePageReplacementSendResult;
    },
    async upload(scope, file, signal) {
      requireInput(validReplacementScope(scope) && validReplacementUpload(file));
      const intent = { ...scope };
      const input = { ...file, source: { ...file.source } };
      const value = await documentRequest(intent, { operation: 'upload-replacement', replacementRequestId: intent.replacementRequestId,
        ...input }, signal);
      return readReplacementUpload(value, intent, input);
    },
    async retry(scope, requestId, signal) {
      requireInput(validReplacementScope(scope) && identifier(requestId));
      const intent = { ...scope };
      const value = await documentRequest(intent, { operation: 'retry-replacement', replacementRequestId: intent.replacementRequestId,
        requestId }, signal);
      return readReplacementUpload(value, intent);
    },
    preview(scope, versionId, previewId, page, signal) {
      requireInput(validReplacementScope(scope));
      return fetchIntakeDocumentPreview({ caseId: scope.taxFilingCaseId, replacementRequestId: scope.replacementRequestId,
        versionId, previewId, page }, signal);
    },
  };
}
