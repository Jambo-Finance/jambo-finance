import { isUuidV4 } from '@/lib/route-identifiers';
import { isIntakeReview } from '@/features/client-account/intake-client';
import type {
  StaffIntakeSubmissionConfirmation, StaffIntakeSubmissionDetail, StaffIntakeSubmissionList, StaffIntakeSubmissionSummary,
} from '@/features/client-account/intake-contracts';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => object(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const opaque = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 256 && !/\p{Cc}/u.test(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && isUuidV4(value);
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)
  && value > 0 && value <= 2_147_483_647;
const instant = (value: unknown): value is string => typeof value === 'string' && value.length <= 40
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const viewer = (value: unknown) => exact(value, ['userId', 'sessionId']) && opaque(value.userId) && opaque(value.sessionId);
const unavailable = (): never => { throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502); };

export type IntakeSubmissionCursor = { createdAt: string; id: string };
export type SpousePermissionCursor = { id: string };
export type StaffIntakeSubmissionPage = StaffIntakeSubmissionList & { nextCursor: IntakeSubmissionCursor | null };
export type StaffSpousePermissionPage = StaffSpousePermissionList & { nextCursor: SpousePermissionCursor | null };

function submissionCursor(value: unknown): value is IntakeSubmissionCursor {
  if (!exact(value, ['createdAt', 'id']) || !identifier(value.id) || typeof value.createdAt !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value.createdAt)) return false;
  return instant(value.createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z'));
}
function spouseCursor(value: unknown): value is SpousePermissionCursor {
  return exact(value, ['id']) && identifier(value.id);
}

function summary(value: unknown): value is StaffIntakeSubmissionSummary {
  return exact(value, ['id', 'taxFilingCaseId', 'taxYear', 'revision', 'sentAt', 'mode',
    'ruleSetVersionId', 'taxSlayerMappingVersionId']) && identifier(value.id) && identifier(value.taxFilingCaseId)
    && value.taxYear === 2026 && revision(value.revision) && instant(value.sentAt)
    && (value.mode === 'local-rehearsal' || value.mode === 'ordinary' && value.taxSlayerMappingVersionId === null)
    && identifier(value.ruleSetVersionId) && (value.taxSlayerMappingVersionId === null || identifier(value.taxSlayerMappingVersionId));
}
function confirmation(value: unknown): value is StaffIntakeSubmissionConfirmation {
  return exact(value, ['id', 'requestId', 'taxFilingCaseId', 'revision', 'reviewToken', 'sentAt', 'mode', 'caseStatus'])
    && identifier(value.id) && identifier(value.requestId) && identifier(value.taxFilingCaseId) && revision(value.revision)
    && typeof value.reviewToken === 'string' && /^[0-9a-f]{64}$/.test(value.reviewToken) && instant(value.sentAt)
    && (value.caseStatus === 'DRAFT' && (value.mode === 'local-rehearsal' || value.mode === 'ordinary')
      || value.caseStatus === 'READY_FOR_STAFF' && value.mode === 'ordinary'
      || value.caseStatus === 'PREP_IN_PROGRESS' && (value.mode === 'local-rehearsal' || value.mode === 'ordinary'));
}

export function readStaffIntakeSubmissionList(value: unknown): StaffIntakeSubmissionList {
  if (!exact(value, ['viewer', 'submissions']) || !viewer(value.viewer) || !Array.isArray(value.submissions)
    || value.submissions.length > 25 || !value.submissions.every(summary)
    || new Set(value.submissions.map(row => row.id)).size !== value.submissions.length) return unavailable();
  return value as StaffIntakeSubmissionList;
}
export function readStaffIntakeSubmissionPage(value: unknown): StaffIntakeSubmissionPage {
  if (!exact(value, ['viewer', 'submissions', 'nextCursor'])
    || value.nextCursor !== null && !submissionCursor(value.nextCursor)) return unavailable();
  const page = readStaffIntakeSubmissionList({ viewer: value.viewer, submissions: value.submissions });
  if (value.nextCursor && page.submissions.at(-1)?.id !== value.nextCursor.id) return unavailable();
  return { ...page, nextCursor: value.nextCursor };
}
export function readStaffIntakeSubmissionDetail(value: unknown, taxFilingCaseId: string, submissionId?: string): StaffIntakeSubmissionDetail {
  if (!exact(value, ['viewer', 'submission']) || !viewer(value.viewer)
    || !exact(value.submission, ['confirmation', 'review']) || !confirmation(value.submission.confirmation)
    || !isIntakeReview(value.submission.review)) return unavailable();
  const { confirmation: sent, review } = value.submission;
  const ordinary = sent.mode === 'ordinary';
  if (!review.versionSelection || sent.taxFilingCaseId !== taxFilingCaseId || review.taxFilingCaseId !== taxFilingCaseId
    || submissionId !== undefined && sent.id !== submissionId || sent.revision !== review.revision
    || sent.reviewToken !== review.reviewToken
    || ordinary !== (review.checklistVersion === 'guided-office-v3')
    || sent.caseStatus === 'PREP_IN_PROGRESS' && review.confirmation !== null) return unavailable();
  if (ordinary) {
    if (review.versionSelection.taxSlayerMappingVersionId !== null) return unavailable();
    if (sent.caseStatus === 'PREP_IN_PROGRESS') {
      // A correction has its own Send receipt, never a nested draft confirmation.
      const [file] = review.files;
      if (review.answers.filingStatus !== 'marriedFilingJointly' || review.answers.residenceState !== 'TX'
        || review.files.length !== 1 || file.kind !== 'w2' || file.owner !== 'primary' || file.uploadedBy !== 'primary'
        || file.formNumber !== 1 || file.part !== 'whole' || file.source?.type !== 'employer'
        || file.source.record !== 'w2' || file.source.personId !== undefined
        || review.gates.some(gate => gate.status !== 'ready')
        || !review.requirements.some(item => item.kind === 'w2' && item.status === 'complete'
          && item.sourceId === file.source?.id && item.versionIds.includes(file.versionId))) return unavailable();
      return value as StaffIntakeSubmissionDetail;
    }
    const receipt = review.confirmation;
    if (!receipt
      || receipt.id !== sent.id || receipt.requestId !== sent.requestId || receipt.revision !== sent.revision
      || receipt.reviewToken !== sent.reviewToken || receipt.sentAt !== sent.sentAt) return unavailable();
  }
  return value as StaffIntakeSubmissionDetail;
}

/** The existing Staff transport owns origin, cookies, limits, cancellation and errors. */
export function createStaffIntakeSubmissionsClient(endpoint = '/api/staff/intake-submissions') {
  const client = createWorkspaceClient(endpoint);
  return {
    list: (signal: AbortSignal, locale: 'en' | 'sw') => client.request<unknown>('list', {}, signal, locale)
      .then(readStaffIntakeSubmissionList),
    listPage: (signal: AbortSignal, locale: 'en' | 'sw', cursor?: IntakeSubmissionCursor, limit?: number) =>
      client.request<unknown>('listPage', { cursor, limit }, signal, locale).then(readStaffIntakeSubmissionPage),
    read: (input: { taxFilingCaseId: string; submissionId?: string }, signal: AbortSignal, locale: 'en' | 'sw') => {
      if (!identifier(input.taxFilingCaseId) || input.submissionId !== undefined && !identifier(input.submissionId)) {
        throw new WorkspaceRequestError('INVALID_REQUEST', 400);
      }
      return client.request<unknown>('read', input, signal, locale)
        .then(value => readStaffIntakeSubmissionDetail(value, input.taxFilingCaseId, input.submissionId));
    },
  };
}

export type SpousePermissionRequest = {
  taxFilingCaseId: string; intakeRevision: number; spousePersonId: string; spouseName: string; personBindingHash: string;
  permission: { id: string; decision: 'grant' | 'revoke'; sequence: number; active: boolean; createdAt: string; reason: string } | null;
  mode: 'mock-development';
};
export type StaffSpousePermissionList = { viewer: { userId: string; sessionId: string }; requests: readonly SpousePermissionRequest[] };
export type StaffSpousePermissionDetail = { viewer: { userId: string; sessionId: string }; request: SpousePermissionRequest };
export type StaffSpousePermissionInput = {
  taxFilingCaseId: string; spousePersonId: string; personBindingHash: string; expectedIntakeRevision: number;
  expectedPermissionId: string | null; decision: 'grant' | 'revoke'; reason: string; requestId: string;
};
const reason = (value: unknown): value is string => typeof value === 'string' && value.trim() === value && value.length > 0
  && new TextEncoder().encode(value).byteLength <= 512 && !/\p{Cc}/u.test(value);
const binding = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
function permissionRequest(value: unknown): value is SpousePermissionRequest {
  if (!exact(value, ['taxFilingCaseId', 'intakeRevision', 'spousePersonId', 'spouseName', 'personBindingHash', 'permission', 'mode'])
    || !identifier(value.taxFilingCaseId) || !revision(value.intakeRevision) || !identifier(value.spousePersonId)
    || !opaque(value.spouseName) || value.spouseName.length > 120 || !binding(value.personBindingHash)
    || value.mode !== 'mock-development') return false;
  const permission = value.permission;
  return permission === null || exact(permission, ['id', 'decision', 'sequence', 'active', 'createdAt', 'reason'])
    && identifier(permission.id) && ['grant', 'revoke'].includes(permission.decision as string)
    && revision(permission.sequence) && typeof permission.active === 'boolean'
    && (permission.decision !== 'revoke' || permission.active === false) && instant(permission.createdAt) && reason(permission.reason);
}
export function readStaffSpousePermissionList(value: unknown): StaffSpousePermissionList {
  if (!exact(value, ['viewer', 'requests']) || !viewer(value.viewer) || !Array.isArray(value.requests)
    || value.requests.length > 10 || !value.requests.every(permissionRequest)
    || new Set(value.requests.map(row => row.taxFilingCaseId)).size !== value.requests.length) return unavailable();
  return value as StaffSpousePermissionList;
}
export function readStaffSpousePermissionPage(value: unknown): StaffSpousePermissionPage {
  if (!exact(value, ['viewer', 'requests', 'nextCursor']) || value.nextCursor !== null
    && !spouseCursor(value.nextCursor)) return unavailable();
  const page = readStaffSpousePermissionList({ viewer: value.viewer, requests: value.requests });
  if (value.nextCursor && page.requests.at(-1)?.taxFilingCaseId !== value.nextCursor.id) return unavailable();
  return { ...page, nextCursor: value.nextCursor };
}
export function readStaffSpousePermissionDetail(value: unknown, caseId: string): StaffSpousePermissionDetail {
  if (!exact(value, ['viewer', 'request']) || !viewer(value.viewer) || !permissionRequest(value.request)
    || value.request.taxFilingCaseId !== caseId) return unavailable();
  return value as StaffSpousePermissionDetail;
}
export function readStaffSpousePermissionRecorded(value: unknown, input: StaffSpousePermissionInput): StaffSpousePermissionDetail {
  if (!exact(value, ['viewer', 'request', 'receipt']) || !viewer(value.viewer) || !permissionRequest(value.request)
    || !exact(value.receipt, ['id', 'decision', 'sequence', 'requestId', 'createdAt', 'mode'])
    || !identifier(value.receipt.id) || value.receipt.requestId !== input.requestId || value.receipt.decision !== input.decision
    || !revision(value.receipt.sequence) || !instant(value.receipt.createdAt) || value.receipt.mode !== 'mock-development'
    || value.request.taxFilingCaseId !== input.taxFilingCaseId || value.request.spousePersonId !== input.spousePersonId
    || value.request.personBindingHash !== input.personBindingHash || value.request.intakeRevision !== input.expectedIntakeRevision
    || value.request.permission?.id !== value.receipt.id || value.request.permission.sequence !== value.receipt.sequence
    || value.request.permission.decision !== input.decision || value.request.permission.reason !== input.reason
    || value.request.permission.createdAt !== value.receipt.createdAt) return unavailable();
  return { viewer: value.viewer as StaffSpousePermissionDetail['viewer'], request: value.request };
}
export function createStaffSpousePermissionsClient(endpoint = '/api/staff/intake-spouse-permissions') {
  const client = createWorkspaceClient(endpoint);
  return {
    ...client,
    list: (signal: AbortSignal, locale: 'en' | 'sw') => client.request<unknown>('list', {}, signal, locale).then(readStaffSpousePermissionList),
    listPage: (signal: AbortSignal, locale: 'en' | 'sw', cursor?: SpousePermissionCursor, limit?: number) =>
      client.request<unknown>('listPage', { cursor, limit }, signal, locale).then(readStaffSpousePermissionPage),
    read: (input: { taxFilingCaseId: string }, signal: AbortSignal, locale: 'en' | 'sw') => {
      if (!identifier(input.taxFilingCaseId)) throw new WorkspaceRequestError('INVALID_REQUEST', 400);
      return client.request<unknown>('read', input, signal, locale).then(value => readStaffSpousePermissionDetail(value, input.taxFilingCaseId));
    },
    async request<Result>(operation: string, body: object = {}, signal?: AbortSignal, locale: 'en' | 'sw' = 'en'): Promise<Result> {
      if (operation !== 'record' || !exact(body, ['taxFilingCaseId', 'spousePersonId', 'personBindingHash', 'expectedIntakeRevision',
        'expectedPermissionId', 'decision', 'reason', 'requestId']) || !identifier(body.taxFilingCaseId)
        || !identifier(body.spousePersonId) || !binding(body.personBindingHash) || !revision(body.expectedIntakeRevision)
        || body.expectedPermissionId !== null && !identifier(body.expectedPermissionId)
        || !['grant', 'revoke'].includes(body.decision as string) || !reason(body.reason) || !identifier(body.requestId)) {
        throw new WorkspaceRequestError('INVALID_REQUEST', 400);
      }
      const input = body as StaffSpousePermissionInput;
      let response: unknown;
      try { response = await client.request<unknown>('record', input, signal, locale); }
      catch (error) {
        if (error instanceof WorkspaceRequestError && error.status === 409 && error.code === 'INTAKE_CHANGED') {
          throw new WorkspaceRequestError('WORKSPACE_CHANGED', 409);
        }
        throw error;
      }
      const value = readStaffSpousePermissionRecorded(response, input);
      return value as Result;
    },
  };
}
