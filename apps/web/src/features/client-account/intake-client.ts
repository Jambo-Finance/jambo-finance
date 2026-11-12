import { readAccountSessionStatus } from '../staff-session/http-client';
import { readAccountProfile } from './account-client';
import type {
  IntakeAdmission, IntakeAdmissionDraft, IntakeAdmissionInput, IntakeAnswers, IntakeListInput, IntakeListResult,
  IntakeOpenInput, IntakeOpenResult, IntakeOperation, IntakeResult,
} from './intake-contracts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const filingStatuses = new Set(['single', 'marriedFilingJointly', 'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse']);
const residenceStates = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
const codes = new Set(['INVALID_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN',
  'INTAKE_SELECTION_REQUIRED', 'INTAKE_CHANGED', 'REQUEST_KEY_REUSED', 'INTAKE_UNAVAILABLE']);
const maximumResponseBytes = 65_536;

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
  save(input: { taxFilingCaseId: string; expectedRevision: number; requestId: string; answers: IntakeAnswers }, signal: AbortSignal): Promise<IntakeResult>;
};

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => record(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const identifier = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const viewerId = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 256;
const revision = (value: unknown) => Number.isInteger(value) && typeof value === 'number' && value >= 0 && value <= 2_147_483_647;
const instant = (value: unknown) => typeof value === 'string' && value.length <= 40
  && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
function answers(value: unknown): value is IntakeAnswers {
  return exact(value, ['filingStatus', 'residenceState', 'dependentCount'])
    && (value.filingStatus === null || typeof value.filingStatus === 'string' && filingStatuses.has(value.filingStatus))
    && (value.residenceState === null || typeof value.residenceState === 'string' && residenceStates.has(value.residenceState))
    && (value.dependentCount === null || typeof value.dependentCount === 'number'
      && Number.isInteger(value.dependentCount) && value.dependentCount >= 0 && value.dependentCount <= 99);
}
function validResult(value: unknown, list: boolean, includeProgress: boolean): boolean {
  if (!exact(value, list ? ['viewerUserId', 'drafts'] : ['viewerUserId', 'intake'])
    || !viewerId(value.viewerUserId)) return false;
  const keys = ['taxFilingCaseId', 'taxYear', 'revision', 'updatedAt'];
  if (!list) keys.push('answers');
  if (includeProgress) keys.push('answeredCount');
  const row = (entry: unknown) => exact(entry, keys)
    && identifier(entry.taxFilingCaseId) && entry.taxYear === 2026 && revision(entry.revision)
    && instant(entry.updatedAt) && (list || answers(entry.answers))
    && (!includeProgress || typeof entry.answeredCount === 'number'
      && Number.isInteger(entry.answeredCount) && entry.answeredCount >= 0 && entry.answeredCount <= 3);
  if (!list) return row(value.intake);
  return Array.isArray(value.drafts) && value.drafts.length <= 50 && value.drafts.every(row)
    && new Set(value.drafts.map(entry => entry.taxFilingCaseId)).size === value.drafts.length;
}
export function isIntakeListResult(value: unknown, includeProgress: boolean): value is IntakeListResult {
  return validResult(value, true, includeProgress);
}
function validOpenResult(value: unknown): value is IntakeOpenResult {
  if (!record(value)) return false;
  const { kind, ...projection } = value;
  if (kind === 'chooser') return validResult(projection, true, false);
  return kind === 'selected' && validResult(projection, false, false);
}
function unavailableDraft(value: unknown): value is Extract<IntakeAdmissionDraft, { kind: 'unavailable' }> {
  return exact(value, ['kind', 'code']) && value.kind === 'unavailable'
    && (value.code === 'FORBIDDEN' || value.code === 'INTAKE_CHANGED' || value.code === 'INTAKE_UNAVAILABLE');
}
function readAdmission(value: unknown): IntakeAdmission {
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
          && (draft === null || unavailableDraft(draft) || validOpenResult(draft) && draft.viewerUserId === profile.viewer.userId)) {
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

/** Same-origin transport only. Native cookies identify the account. */
export function createIntakeClient(endpoint = '/api/account/intake', options: { timeoutMilliseconds?: number } = {}): IntakeClient {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) throw new Error('A same-origin absolute intake path is required.');
  const timeout = options.timeoutMilliseconds ?? 15_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw new Error('A bounded intake deadline is required.');
  async function request<T>(operation: IntakeOperation, input: object, parent: AbortSignal): Promise<T> {
    if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)]);
    let response: Response;
    let outgoing: Promise<Response> | undefined;
    try {
      outgoing = fetch(endpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ operation, input }), signal });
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
    if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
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
    const list = operation === 'list';
    const includeProgress = list && 'includeProgress' in input;
    if (!exact(value, ['data'])) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    if (operation === 'admit') return readAdmission(value.data) as T;
    if (!(operation === 'open' ? validOpenResult(value.data) : validResult(value.data, list, includeProgress))) {
      throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    }
    return value.data as T;
  }
  function requireInput(valid: boolean) { if (!valid) throw new IntakeRequestError('INVALID_REQUEST', 400); }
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
      && revision(input.expectedRevision) && answers(input.answers));
      return request('save', { taxFilingCaseId: input.taxFilingCaseId, expectedRevision: input.expectedRevision,
        requestId: input.requestId, answers: { filingStatus: input.answers.filingStatus,
          residenceState: input.answers.residenceState, dependentCount: input.answers.dependentCount } }, signal); },
  };
}
