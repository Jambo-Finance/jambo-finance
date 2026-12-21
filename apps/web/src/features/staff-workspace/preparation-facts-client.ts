'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Locale } from '@/localization/routing';
import type { PreparationFactObservation, PreparationFactReadings, PreparationFactReceipt,
  PreparationFactsResult, PreparationFactsAdmissionResult, PreparationFactsAdmissionReceipt,
  PreparationFactReplacementRequestReceipt, Submitted1099Result } from '@/server/tax-filing-cases/preparation-facts';
import type { CurrentPreparationQuote, PreparationQuoteReference } from '@/server/tax-filing-cases/preparation-quote-model';
import { isSessionPolicyReason } from '../staff-session/http-client';
import { isGuidedDocumentReceipts, isIntakeDocumentSafety, isGuidedW2FormNumber, orderedGuidedW2FormFiles, guidedIntakeMaximumBytes, guidedIntakeMaximumReceipts,
  type GuidedDocumentReceipt, type IntakeDocumentSafety } from '../client-account/intake-contracts';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';

export type { PreparationFactObservation, PreparationFactReadings };
export type PreparationFacts = PreparationFactsResult & { capabilities: { canRequestReplacement?: true } };
export type PreparationFactsSelection = Readonly<{
  taxFilingCaseId: string; submissionId: string; sourceId: string; documentVersionId: string;
  formNumber?: number; pageVersionIds?: readonly string[];
}>;
type SourceInput = Pick<PreparationFactsSelection, 'taxFilingCaseId' | 'submissionId' | 'sourceId' | 'documentVersionId' | 'formNumber'>;
type ViewerInput = SourceInput & Readonly<{ expectedViewerUserId: string; expectedViewerSessionId: string }>;
type AttachmentInput = Pick<ViewerInput, 'taxFilingCaseId' | 'submissionId' | 'expectedViewerUserId' | 'expectedViewerSessionId'>;
export type PreparationFactAction = Readonly<{ action: 'check'; readings: PreparationFactReadings }
  | { action: 'correct'; readings: PreparationFactReadings; reason: string }
  | { action: 'approve' }>;
type RecordInput = ViewerInput & PreparationFactAction & Readonly<{
  requestId: string; expectedSourceToken: string; expectedReviewRevision: number;
}>;
type PreviewInput = Readonly<{ caseId: string; versionId: string; previewId: string; page: number; pageDocumentVersionId?: string }>;
type ReplacementInput = ViewerInput & Readonly<{ pageDocumentVersionId: string; expectedSourceToken: string;
  requestId: string; instruction: string }>;
type ReplacementAttempt = Readonly<{ scope: string; key: string; epoch: number; authority: string; input: ReplacementInput;
  part: GuidedDocumentReceipt['part']; page: number; phase: 'sending' | 'uncertain' | 'requested' | 'changed' }>;

const validReplacementInstruction = (value: string) => Boolean(value.trim()) && new TextEncoder().encode(value).length <= 1024;

function validSelectionMetadata(selection: PreparationFactsSelection) {
  const formNumber = selection.formNumber === undefined ? 1 : selection.formNumber, versions = selection.pageVersionIds;
  return isGuidedW2FormNumber(formNumber)
    && (versions === undefined || Array.isArray(versions) && versions.length > 0 && versions.length <= guidedIntakeMaximumReceipts
      && versions[0] === selection.documentVersionId && new Set(versions).size === versions.length
      && versions.every(value => typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value && !/\p{Cc}/u.test(value)));
}
function sourceInput(selection: PreparationFactsSelection): SourceInput {
  return { taxFilingCaseId: selection.taxFilingCaseId, submissionId: selection.submissionId, sourceId: selection.sourceId,
    documentVersionId: selection.documentVersionId, ...((selection.formNumber ?? 1) > 1 ? { formNumber: selection.formNumber } : {}) };
}
function preparationSelectionKey(selection: PreparationFactsSelection) {
  return JSON.stringify([selection.taxFilingCaseId, selection.submissionId, selection.sourceId, selection.documentVersionId,
    selection.formNumber ?? 1, selection.pageVersionIds ?? null]);
}

/** The native local consumer and injected rehearsal fixtures share this
 * contract. A port grants no authority and creates no file-safety evidence. */
export type PreparationFactsPort = Readonly<{
  mode: 'synthetic-rehearsal';
  read: (input: ViewerInput, signal: AbortSignal, locale: Locale) => Promise<unknown>;
  record: (input: RecordInput, signal: AbortSignal, locale: Locale) => Promise<unknown>;
  requestReplacement?: (input: ReplacementInput, signal: AbortSignal, locale: Locale) => Promise<unknown>;
  preview: (input: PreviewInput, signal: AbortSignal, locale: Locale) => Promise<Blob>;
}>;

export type PreparationFactsAdmission = PreparationFactsAdmissionResult;
type AdmissionInput = ViewerInput & Readonly<{ requestId: string; expectedReviewToken: string;
  expectedSourceToken: string; confirmed: true }>;
export type PreparationFactsAdmissionPort = Readonly<{
  mode: 'synthetic-rehearsal';
  readAdmission: (input: ViewerInput, signal: AbortSignal, locale: Locale) => Promise<unknown>;
  admit: (input: AdmissionInput, signal: AbortSignal, locale: Locale) => Promise<unknown>;
}>;

function previewAborted(parent: AbortSignal, signal: AbortSignal): never {
  if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', signal.aborted ? 503 : 502);
}
async function duringPreview<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

const preparationEndpoint = '/api/staff-workspace/preparation';

async function requestCheckedPreview(operation: 'previewDocument' | 'previewSubmitted1099' | 'previewAttachment',
  input: (ViewerInput | (AttachmentInput & { versionId: string })) & Readonly<{ previewId: string; page: number; pageDocumentVersionId?: string }>,
  parent: AbortSignal, locale: Locale): Promise<Blob> {
  parent.throwIfAborted();
  const maximumBytes = 4 * 1024 * 1024;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
  let response: Response, outgoing: Promise<Response> | undefined;
  try {
    outgoing = fetch(preparationEndpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { accept: 'image/png', 'content-type': 'application/json', 'x-jambo-finance-locale': locale },
      body: JSON.stringify({ operation, input }) });
    response = await duringPreview(outgoing, signal);
  } catch {
    void outgoing?.then(value => value.body?.cancel()).catch(() => {});
    if (signal.aborted) previewAborted(parent, signal);
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 503);
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new WorkspaceRequestError(response.status === 401 ? 'SESSION_REQUIRED'
      : response.status === 409 ? 'WORKSPACE_CHANGED' : 'WORKSPACE_UNAVAILABLE', response.status);
  }
  // Next can stream the mounted route without its transport Content-Length.
  const transportLength = response.headers.get('content-length');
  const previewLength = response.headers.get('x-jambo-finance-preview-length');
  const length = previewLength ?? transportLength;
  const declaredBytes = length !== null && /^\d+$/.test(length) ? Number(length) : NaN;
  const cache = response.headers.get('cache-control')?.toLowerCase().split(',').map(value => value.trim()) ?? [];
  const vary = response.headers.get('vary')?.toLowerCase().split(',').map(value => value.trim()) ?? [];
  const csp = response.headers.get('content-security-policy')?.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ');
  if (response.redirected || response.status !== 200 || response.headers.get('content-type')?.trim().toLowerCase() !== 'image/png'
    || !response.body || !Number.isSafeInteger(declaredBytes) || declaredBytes < 8 || declaredBytes > maximumBytes
    || transportLength !== null && transportLength !== length
    || !cache.includes('private') || !cache.includes('no-store') || cache.includes('public')
    || response.headers.get('x-content-type-options')?.trim().toLowerCase() !== 'nosniff'
    || response.headers.get('cross-origin-resource-policy')?.trim().toLowerCase() !== 'same-origin'
    || csp !== "default-src 'none'; sandbox" || ['cookie', 'origin', 'sec-fetch-site'].some(value => !vary.includes(value))) {
    void response.body?.cancel().catch(() => {});
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0, joined: Uint8Array<ArrayBuffer>;
  try {
    while (true) {
      const chunk = await duringPreview(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumBytes || bytes > declaredBytes) throw new Error('Preview response limit exceeded.');
      chunks.push(chunk.value);
    }
    if (bytes !== declaredBytes) throw new Error('Preview response length changed.');
    joined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (signature.some((value, index) => joined[index] !== value)) throw new Error('Invalid PNG preview.');
  } catch {
    if (signal.aborted) previewAborted(parent, signal);
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (signal.aborted) previewAborted(parent, signal);
  return new Blob([joined], { type: 'image/png' });
}

/** Native-cookie local transport. The server's configured rehearsal policy and
 * current exact form/preview grants remain authoritative for every operation. */
export function createPreparationFactsHttpPort(selection: PreparationFactsSelection,
  viewer: Readonly<{ userId: string; sessionId: string }>): PreparationFactsPort & PreparationFactsAdmissionPort {
  const client = createWorkspaceClient(preparationEndpoint);
  // Copy primitive bindings so a later caller mutation cannot retarget this port.
  const bound: ViewerInput = { ...sourceInput(selection),
    expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId };
  const pageVersionIds = selection.pageVersionIds ? [...selection.pageVersionIds] : undefined;
  const commonKeys = Object.keys(bound).sort();
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const opaque = (value: unknown): value is string => typeof value === 'string' && value.length > 0
    && value.length <= 256 && value.trim() === value && !/\p{Cc}/u.test(value);
  const inputFailure = () => { throw new WorkspaceRequestError('INVALID_REQUEST', 400); };
  if (!validSelectionMetadata(selection) || !uuid.test(bound.taxFilingCaseId) || !uuid.test(bound.submissionId)
    || Object.entries(bound).some(([key, value]) => key !== 'formNumber' && !opaque(value))) inputFailure();
  function assertBound(input: ViewerInput, locale: Locale) {
    if (!input || typeof input !== 'object' || (locale !== 'en' && locale !== 'sw')
      || commonKeys.some(key => input[key as keyof ViewerInput] !== bound[key as keyof ViewerInput])) inputFailure();
  }
  return {
    mode: 'synthetic-rehearsal',
    readAdmission(input, signal, locale) {
      assertBound(input, locale);
      if (Object.keys(input).sort().join(',') !== commonKeys.join(',')) inputFailure();
      return client.request('readFactsAdmission', input, signal, locale);
    },
    admit(input, signal, locale) {
      assertBound(input, locale);
      const keys = [...commonKeys, 'requestId', 'expectedReviewToken', 'expectedSourceToken', 'confirmed'].sort();
      if (Object.keys(input).sort().join(',') !== keys.join(',') || input.confirmed !== true) inputFailure();
      return client.request('admitFacts', input, signal, locale);
    },
    read(input, signal, locale) {
      assertBound(input, locale);
      if (Object.keys(input).sort().join(',') !== commonKeys.join(',')) inputFailure();
      return client.request('readFacts', input, signal, locale);
    },
    record(input, signal, locale) {
      assertBound(input, locale);
      const keys = [...commonKeys, 'action', 'requestId', 'expectedSourceToken', 'expectedReviewRevision',
        ...(input.action === 'approve' ? [] : ['readings']), ...(input.action === 'correct' ? ['reason'] : [])].sort();
      if (!['check', 'correct', 'approve'].includes(input.action) || Object.keys(input).sort().join(',') !== keys.join(',')) inputFailure();
      return client.request('recordFacts', input, signal, locale);
    },
    requestReplacement(input, signal, locale) {
      assertBound(input, locale);
      const keys = [...commonKeys, 'expectedSourceToken', 'pageDocumentVersionId', 'requestId', 'instruction'].sort();
      if (Object.keys(input).sort().join(',') !== keys.join(',') || !admissionUuid(input.requestId)
        || !hash(input.expectedSourceToken) || !opaque(input.pageDocumentVersionId)
        || !(pageVersionIds ?? [bound.documentVersionId]).includes(input.pageDocumentVersionId)
        || typeof input.instruction !== 'string' || !validReplacementInstruction(input.instruction)) inputFailure();
      return client.request('requestReplacement', input, signal, locale);
    },
    async preview(input, parent, locale) {
      if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      if (!input || typeof input !== 'object') inputFailure();
      const previewKeys = ['caseId', 'page', 'previewId', 'versionId', ...(Object.hasOwn(input, 'pageDocumentVersionId') ? ['pageDocumentVersionId'] : [])].sort();
      if (Object.keys(input).sort().join(',') !== previewKeys.join(',')
        || input.caseId !== bound.taxFilingCaseId || input.versionId !== bound.documentVersionId || !opaque(input.previewId)
        || Object.hasOwn(input, 'pageDocumentVersionId') && (!opaque(input.pageDocumentVersionId)
          || pageVersionIds !== undefined && !pageVersionIds.includes(input.pageDocumentVersionId))
        || !Number.isInteger(input.page) || input.page < 1 || input.page > 20 || (locale !== 'en' && locale !== 'sw')) inputFailure();
      return requestCheckedPreview('previewDocument', { ...bound, previewId: input.previewId, page: input.page,
        ...(input.pageDocumentVersionId !== undefined ? { pageDocumentVersionId: input.pageDocumentVersionId } : {}) }, parent, locale);
    },
  };
}
type Submitted1099Selection = Omit<SourceInput, 'formNumber'>;
export type Submitted1099Preview = Omit<Submitted1099Result, 'safety'> & Readonly<{
  safety: IntakeDocumentSafety & Readonly<{ status: 'safe'; preview: NonNullable<IntakeDocumentSafety['preview']> }>;
}>;

/** This reader selects one exact submitted 1099 and reuses the same bounded
 * page transport as W-2. The server rechecks the assignment and grant for every page. */
export function createSubmitted1099PreviewHttpPort(selection: Submitted1099Selection,
  viewer: Readonly<{ userId: string; sessionId: string }>, file: GuidedDocumentReceipt) {
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId } = selection;
  const bound = { taxFilingCaseId, submissionId, sourceId, documentVersionId,
    expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId };
  const inputFailure = () => { throw new WorkspaceRequestError('INVALID_REQUEST', 400); };
  if (![taxFilingCaseId, submissionId, sourceId, documentVersionId].every(admissionUuid)
    || !isGuidedDocumentReceipts([file]) || file.versionId !== documentVersionId || file.kind !== 'support'
    || file.owner !== 'primary' || file.uploadedBy !== 'primary' || file.formNumber !== 1 || file.part !== 'whole'
    || file.source?.type !== 'form1099' || file.source.id !== sourceId || file.source.record !== '1099'
    || file.source.personId !== undefined || [bound.expectedViewerUserId, bound.expectedViewerSessionId].some(value =>
      typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value)) inputFailure();
  const submitted = { ...file, receipt: { ...file.receipt } };
  const client = createWorkspaceClient(preparationEndpoint);
  let currentRead: symbol | undefined;
  let admission: { data: Submitted1099Preview; previewId: string; pageCount: number } | undefined;
  const superseded = () => new DOMException('The operation was aborted.', 'AbortError');

  return {
    async read(signal: AbortSignal, locale: Locale): Promise<Submitted1099Preview> {
      signal.throwIfAborted();
      if (locale !== 'en' && locale !== 'sw') inputFailure();
      const request = Symbol();
      currentRead = request;
      admission = undefined;
      const value = await client.request<unknown>('readSubmitted1099', bound, signal, locale);
      signal.throwIfAborted();
      if (currentRead !== request) throw superseded();
      if (!record(value) || !exactKeys(value, ['authorityToken', 'documentVersionId', 'safety', 'sourceId',
        'submissionId', 'taxFilingCaseId', 'viewer']) || !record(value.viewer) || !exactKeys(value.viewer, ['sessionId', 'userId'])
        || value.viewer.userId !== bound.expectedViewerUserId || value.viewer.sessionId !== bound.expectedViewerSessionId
        || value.taxFilingCaseId !== taxFilingCaseId || value.submissionId !== submissionId || value.sourceId !== sourceId
        || value.documentVersionId !== documentVersionId || !hash(value.authorityToken)) return invalid();
      const safety = [value.safety];
      if (!isIntakeDocumentSafety(safety, [submitted]) || safety[0].status !== 'safe'
        || !safety[0].preview || !admissionUuid(safety[0].preview.id)) return invalid();
      const data = value as Submitted1099Preview;
      const { id: previewId, pageCount } = safety[0].preview;
      admission = { data, previewId, pageCount };
      return data;
    },
    async preview(data: Submitted1099Preview, page: number, signal: AbortSignal, locale: Locale): Promise<Blob> {
      signal.throwIfAborted();
      const checked = admission;
      if (!checked || checked.data !== data || !Number.isInteger(page) || page < 1 || page > checked.pageCount
        || (locale !== 'en' && locale !== 'sw')) return inputFailure();
      try {
        const image = await requestCheckedPreview('previewSubmitted1099', { ...bound, previewId: checked.previewId, page }, signal, locale);
        if (checked !== admission) throw superseded();
        return image;
      } catch (error) {
        if (checked === admission && error instanceof WorkspaceRequestError && [401, 403, 409].includes(error.status)) admission = undefined;
        throw error;
      }
    },
  };
}

export const submittedAttachmentTags = ['business-income', 'business-expenses', 'supporting-document'] as const;
type AttachmentTag = typeof submittedAttachmentTags[number];
const attachmentFileTypes = ['application/pdf', 'image/jpeg', 'image/png'] as const;

export type SubmittedAttachment = Readonly<{
  versionId: string;
  tag: AttachmentTag | 'w2';
  safety: IntakeDocumentSafety;
  canPreview: boolean;
  replacement?: Readonly<{ taxFilingCaseId: string; submissionId: string; sourceId: string; documentVersionId: string;
    expectedSourceToken: string; formNumber: 1; part: 'whole'; page: 1 }>;
}>;

function readAttachmentReplacement(value: unknown, scope: Pick<AttachmentInput, 'taxFilingCaseId' | 'submissionId'>,
  file: GuidedDocumentReceipt | undefined, safety: IntakeDocumentSafety, canPreview: boolean): NonNullable<SubmittedAttachment['replacement']> {
  if (!record(value) || !exactKeys(value, ['taxFilingCaseId', 'submissionId', 'sourceId', 'documentVersionId',
    'expectedSourceToken', 'formNumber', 'part', 'page']) || value.taxFilingCaseId !== scope.taxFilingCaseId
    || value.submissionId !== scope.submissionId || !file || file.kind !== 'w2' || file.owner !== 'primary'
    || file.uploadedBy !== 'primary' || file.source?.type !== 'employer' || file.source.record !== 'w2'
    || file.source.personId !== undefined || file.formNumber !== 1 || file.part !== 'whole'
    || value.sourceId !== file.source.id || value.documentVersionId !== file.versionId || value.formNumber !== 1
    || value.part !== 'whole' || value.page !== 1 || !hash(value.expectedSourceToken)
    || !canPreview || safety.current !== true || safety.status !== 'safe' || safety.preview?.pageCount !== 1) return invalid();
  return Object.freeze({ taxFilingCaseId: scope.taxFilingCaseId, submissionId: scope.submissionId, sourceId: file.source.id,
    documentVersionId: file.versionId, expectedSourceToken: value.expectedSourceToken, formNumber: 1, part: 'whole', page: 1 });
}

export type StaffNoticeIssue = Readonly<{
  kind: 'review-ready' | 'replacement-needed' | 'filing-update';
  status: 'failed' | 'needs-review';
}>;

type AttachmentRequest = Readonly<{
  requestId: string;
  status: 'awaiting-files' | 'files-received';
  requestedFileCount: number;
  receivedFileCount: number;
  instruction?: string;
}>;

export function isFileRequestInstruction(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
    && new TextEncoder().encode(value).length <= 240;
}

function readAttachmentRequest(info: unknown): AttachmentRequest {
  if (!record(info)) return invalid();
  const hasInstruction = Object.hasOwn(info, 'instruction');
  if (!exactKeys(info, ['requestId', 'status', 'requestedFileCount', 'receivedFileCount', ...(hasInstruction ? ['instruction'] : [])])
    || !admissionUuid(info.requestId) || (info.status !== 'awaiting-files' && info.status !== 'files-received')
    || typeof info.requestedFileCount !== 'number' || !Number.isSafeInteger(info.requestedFileCount)
    || info.requestedFileCount < 1 || info.requestedFileCount > 4
    || typeof info.receivedFileCount !== 'number' || !Number.isSafeInteger(info.receivedFileCount)
    || info.receivedFileCount < 0 || info.receivedFileCount > info.requestedFileCount
    || (info.status === 'files-received') !== (info.receivedFileCount === info.requestedFileCount)
    || hasInstruction && !isFileRequestInstruction(info.instruction)) return invalid();
  return { requestId: info.requestId, status: info.status,
    requestedFileCount: info.requestedFileCount, receivedFileCount: info.receivedFileCount,
    ...(typeof info.instruction === 'string' ? { instruction: info.instruction } : {}) };
}

export function createSubmittedAttachmentsHttpPort(selection: Pick<AttachmentInput, 'taxFilingCaseId' | 'submissionId'>,
  viewer: Readonly<{ userId: string; sessionId: string }>, files: readonly GuidedDocumentReceipt[]) {
  const { taxFilingCaseId, submissionId } = selection;
  const bound = { taxFilingCaseId, submissionId, expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId };
  const inputFailure = () => { throw new WorkspaceRequestError('INVALID_REQUEST', 400); };
  if (!admissionUuid(taxFilingCaseId) || !admissionUuid(submissionId) || !isGuidedDocumentReceipts(files)
    || [viewer.userId, viewer.sessionId].some(value => !value || value.length > 256 || value.trim() !== value || /\p{Cc}/u.test(value))) inputFailure();
  const saved = new Map(files.map(file => [file.versionId, file]));
  const client = createWorkspaceClient(preparationEndpoint);
  let currentRead: symbol | undefined;
  let offered: readonly SubmittedAttachment[] = [];
  let canRequestFiles = false;
  const completedReplacements = new Set<string>();
  const blockedReplacements = new Set<string>();
  const replacementCommands = new Map<string, ReplacementInput>();
  let writingReplacement = false;
  const superseded = () => new DOMException('The operation was aborted.', 'AbortError');
  function reply(value: unknown, keys: string[]) {
    if (!record(value) || !exactKeys(value, ['viewer', 'taxFilingCaseId', 'submissionId', ...keys])
      || value.taxFilingCaseId !== taxFilingCaseId || value.submissionId !== submissionId
      || !record(value.viewer) || !exactKeys(value.viewer, ['userId', 'sessionId'])
      || value.viewer.userId !== bound.expectedViewerUserId || value.viewer.sessionId !== bound.expectedViewerSessionId) return invalid();
    return value;
  }

  return {
    async read(signal: AbortSignal, locale: Locale) {
      signal.throwIfAborted();
      if (locale !== 'en' && locale !== 'sw') return inputFailure();
      const read = Symbol();
      currentRead = read;
      offered = [];
      canRequestFiles = false;
      blockedReplacements.clear();
      const response = await client.request<unknown>('listAttachments', bound, signal, locale);
      signal.throwIfAborted();
      if (read !== currentRead) throw superseded();
      const optional = ['request', 'canRequestFiles'].filter(key => record(response) && Object.hasOwn(response, key));
      const value = reply(response, ['attachments', ...optional]);
      if (!Array.isArray(value.attachments) || value.attachments.length > guidedIntakeMaximumReceipts
        || optional.includes('canRequestFiles') && (value.canRequestFiles !== true || optional.includes('request'))) return invalid();

      const seen = new Set<string>();
      const attachments = value.attachments.map((item: unknown): SubmittedAttachment => {
        if (!record(item) || !exactKeys(item, ['versionId', 'tag', 'safety', 'canPreview',
          ...(Object.hasOwn(item, 'replacement') ? ['replacement'] : [])])
          || !admissionUuid(item.versionId) || seen.has(item.versionId.toLowerCase())
          || (item.tag !== 'w2' && item.tag !== 'business-income' && item.tag !== 'business-expenses' && item.tag !== 'supporting-document')
          || typeof item.canPreview !== 'boolean' || !record(item.safety)
          || !(admissionUuid(item.safety.documentId) || hash(item.safety.documentId))
          || !hash(item.safety.sha256) || typeof item.safety.sizeBytes !== 'number'
          || !Number.isSafeInteger(item.safety.sizeBytes) || item.safety.sizeBytes < 1
          || item.safety.sizeBytes > guidedIntakeMaximumBytes) return invalid();
        const file = saved.get(item.versionId);
        if (item.tag === 'w2') {
          if (file?.kind !== 'w2' || file.source?.type !== 'employer' || file.source.record !== 'w2') return invalid();
        } else if (file && (file.kind !== 'support' || file.source?.type !== 'business'
          || item.tag !== (file.source.record === 'income' ? 'business-income' : 'business-expenses'))) return invalid();
        const safety = [item.safety];
        const receipt = file?.receipt ?? { documentId: item.safety.documentId, versionId: item.versionId,
          sizeBytes: item.safety.sizeBytes, sha256: item.safety.sha256, state: 'received' as const };
        if (!isIntakeDocumentSafety(safety, [{ versionId: item.versionId, receipt }])
          || item.canPreview && (safety[0].current !== true || safety[0].status !== 'safe'
            || !admissionUuid(safety[0].preview?.id))) return invalid();
        const replacement = Object.hasOwn(item, 'replacement')
          ? readAttachmentReplacement(item.replacement, selection, file, safety[0], item.canPreview) : undefined;
        if (replacement && item.tag !== 'w2') return invalid();
        seen.add(item.versionId.toLowerCase());
        return Object.freeze({ versionId: item.versionId, tag: item.tag, canPreview: item.canPreview,
          safety: Object.freeze({ ...safety[0], preview: safety[0].preview && Object.freeze({ ...safety[0].preview }) }),
          ...(replacement ? { replacement } : {}) });
      });
      const request = optional.includes('request') ? readAttachmentRequest(value.request) : null;
      canRequestFiles = value.canRequestFiles === true;
      offered = Object.freeze(attachments);
      return { attachments: offered, request, canRequestFiles };
    },
    async requestFiles(requestId: string, tags: readonly AttachmentTag[], signal: AbortSignal, locale: Locale, instruction?: string) {
      signal.throwIfAborted();
      if (!canRequestFiles || !admissionUuid(requestId) || tags.length < 1 || tags.length > 4
        || tags.some(tag => !submittedAttachmentTags.includes(tag)) || (locale !== 'en' && locale !== 'sw')
        || instruction !== undefined && !isFileRequestInstruction(instruction)) return inputFailure();
      const slots = tags.map(tag => ({ tag, allowedContentTypes: attachmentFileTypes }));
      const read = currentRead;
      const { request } = reply(await client.request('requestFiles', { ...bound, requestId, slots,
        ...(instruction !== undefined ? { instruction } : {}) }, signal, locale), ['request']);
      signal.throwIfAborted();
      if (read !== currentRead) throw superseded();
      const receipt = readAttachmentRequest(request);
      if (receipt.requestId !== requestId || receipt.requestedFileCount !== slots.length || receipt.instruction !== instruction) return invalid();
      canRequestFiles = false;
      return receipt;
    },
    async requestReplacement(file: SubmittedAttachment, requestId: string, instruction: string, signal: AbortSignal, locale: Locale) {
      signal.throwIfAborted();
      const read = currentRead, replacement = file.replacement;
      if (!read || !offered.includes(file) || file.tag !== 'w2' || !file.canPreview || !replacement
        || writingReplacement || completedReplacements.has(file.versionId) || blockedReplacements.has(file.versionId)
        || !admissionUuid(requestId) || !validReplacementInstruction(instruction) || !instruction.isWellFormed() || instruction.includes('\0')
        || instruction !== instruction.trim() || (locale !== 'en' && locale !== 'sw')) return inputFailure();
      const input: ReplacementInput = { ...bound, sourceId: replacement.sourceId,
        documentVersionId: replacement.documentVersionId, pageDocumentVersionId: file.versionId,
        expectedSourceToken: replacement.expectedSourceToken, requestId, instruction };
      const previous = replacementCommands.get(file.versionId);
      if (previous && (previous.requestId !== requestId || previous.instruction !== instruction
        || previous.sourceId !== input.sourceId || previous.expectedSourceToken !== input.expectedSourceToken)) return inputFailure();
      replacementCommands.set(file.versionId, previous ?? input);
      writingReplacement = true;
      try {
        const response = await client.request<unknown>('requestReplacement', previous ?? input, signal, locale);
        signal.throwIfAborted();
        if (currentRead !== read) throw superseded();
        const receipt = assertReplacementReceipt(response, { input, part: replacement.part });
        replacementCommands.delete(file.versionId);
        completedReplacements.add(file.versionId);
        return receipt;
      } catch (error) {
        if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500 && error.status !== 429) {
          replacementCommands.delete(file.versionId);
          if (currentRead === read) blockedReplacements.add(file.versionId);
        }
        throw error;
      } finally { writingReplacement = false; }
    },
    async readNoticeIssues(signal: AbortSignal, locale: Locale): Promise<readonly StaffNoticeIssue[]> {
      signal.throwIfAborted();
      if (locale !== 'en' && locale !== 'sw') return inputFailure();
      const response = await client.request<unknown>('readNoticeIssues', bound, signal, locale);
      signal.throwIfAborted();
      const { noticeIssues } = reply(response, ['noticeIssues']);
      if (!Array.isArray(noticeIssues) || noticeIssues.length > 3) return invalid();
      const seen = new Set<string>();
      return noticeIssues.map((issue: unknown) => {
        if (!record(issue) || !exactKeys(issue, ['kind', 'status'])
          || (issue.kind !== 'review-ready' && issue.kind !== 'replacement-needed' && issue.kind !== 'filing-update')
          || (issue.status !== 'failed' && issue.status !== 'needs-review') || seen.has(issue.kind)) return invalid();
        seen.add(issue.kind);
        return { kind: issue.kind, status: issue.status };
      });
    },
    async preview(file: SubmittedAttachment, page: number, signal: AbortSignal, locale: Locale) {
      signal.throwIfAborted();
      const current = offered;
      const preview = file.safety.preview;
      if (!current.includes(file) || !file.canPreview || !preview || (locale !== 'en' && locale !== 'sw')
        || !Number.isInteger(page) || page < 1 || page > preview.pageCount) return inputFailure();
      const image = await requestCheckedPreview('previewAttachment', { ...bound, versionId: file.versionId,
        previewId: preview.id, page }, signal, locale);
      if (offered !== current) throw superseded();
      return image;
    },
  };
}

export type OriginalDocumentExportOptions = Readonly<{
  taxFilingCaseId: string;
  viewer: Readonly<{ userId: string; sessionId: string }>;
  files: readonly Readonly<{ versionId: string; purposes: readonly string[] }>[];
}>;

async function readOriginalExportBody(response: Response, maximumBytes: number,
  parent: AbortSignal, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) return invalid();
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await duringPreview(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumBytes) throw new Error('Original response limit exceeded.');
      chunks.push(chunk.value);
    }
    const joined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    return joined;
  } catch {
    if (signal.aborted) previewAborted(parent, signal);
    return invalid();
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Options only describe an exact server-admitted export. Every original read
 * still requires its own current authorization and recent verification. */
export function createOriginalDocumentExportHttpPort(taxFilingCaseId: string,
  viewer: Readonly<{ userId: string; sessionId: string }>) {
  const bound = { taxFilingCaseId, expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId };
  const client = createWorkspaceClient(preparationEndpoint);
  const inputFailure = () => { throw new WorkspaceRequestError('INVALID_REQUEST', 400); };
  const text = (value: unknown, maximumBytes: number): value is string => typeof value === 'string'
    && value.length > 0 && value.trim() === value && value.isWellFormed() && !value.includes('\u0000')
    && new TextEncoder().encode(value).length <= maximumBytes;
  if (!admissionUuid(taxFilingCaseId) || [viewer.userId, viewer.sessionId].some(value =>
    typeof value !== 'string' || value.length > 256 || !text(value, 1024) || /\p{Cc}/u.test(value))) inputFailure();
  let currentRead: symbol | undefined;
  let admission: OriginalDocumentExportOptions | undefined;
  const superseded = () => new DOMException('The operation was aborted.', 'AbortError');
  return {
    async read(signal: AbortSignal, locale: Locale): Promise<OriginalDocumentExportOptions> {
      signal.throwIfAborted();
      if (locale !== 'en' && locale !== 'sw') inputFailure();
      const request = Symbol();
      currentRead = request;
      admission = undefined;
      const value = await client.request<unknown>('readOriginalExportOptions', bound, signal, locale);
      signal.throwIfAborted();
      if (currentRead !== request) throw superseded();
      if (!record(value) || !exactKeys(value, ['taxFilingCaseId', 'viewer', 'files'])
        || value.taxFilingCaseId !== bound.taxFilingCaseId || !record(value.viewer)
        || !exactKeys(value.viewer, ['userId', 'sessionId']) || value.viewer.userId !== bound.expectedViewerUserId
        || value.viewer.sessionId !== bound.expectedViewerSessionId || !Array.isArray(value.files)
        || value.files.length > guidedIntakeMaximumReceipts) return invalid();
      const seen = new Set<string>();
      const files = value.files.map((file: unknown) => {
        if (!record(file) || !exactKeys(file, ['versionId', 'purposes']) || !admissionUuid(file.versionId)
          || seen.has(file.versionId.toLowerCase()) || !Array.isArray(file.purposes)
          || file.purposes.some(purpose => !text(purpose, 80))
          || new Set(file.purposes).size !== file.purposes.length) return invalid();
        seen.add(file.versionId.toLowerCase());
        return Object.freeze({ versionId: file.versionId, purposes: Object.freeze([...file.purposes] as string[]) });
      });
      admission = Object.freeze({ taxFilingCaseId: bound.taxFilingCaseId,
        viewer: Object.freeze({ userId: bound.expectedViewerUserId, sessionId: bound.expectedViewerSessionId }),
        files: Object.freeze(files) });
      return admission;
    },
    async download(file: GuidedDocumentReceipt, purpose: string, reason: string,
      parent: AbortSignal, locale: Locale): Promise<{ blob: Blob; fileName: string }> {
      parent.throwIfAborted();
      const checked = admission;
      if (!checked || (locale !== 'en' && locale !== 'sw') || !isGuidedDocumentReceipts([file])
        || !admissionUuid(file.versionId) || !text(purpose, 80) || typeof reason !== 'string') return inputFailure();
      const note = reason.replace(/\r\n?/g, '\n').trim();
      if (!text(note, 1024) || !checked.files.some(option => option.versionId === file.versionId
        && option.purposes.includes(purpose))) return inputFailure();
      // Pin the immutable receipt before awaiting anything supplied by the server.
      const { versionId, contentType, receipt: { sizeBytes, sha256 } } = file;
      const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
      let outgoing: Promise<Response> | undefined;
      try {
        let response: Response;
        try {
          outgoing = fetch(preparationEndpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
            headers: { accept: contentType, 'content-type': 'application/json', 'x-jambo-finance-locale': locale },
            body: JSON.stringify({ operation: 'exportOriginal', input: { ...bound, versionId, purpose, reason: note } }) });
          response = await duringPreview(outgoing, signal);
        } catch {
          void outgoing?.then(value => value.body?.cancel()).catch(() => {});
          if (signal.aborted) previewAborted(parent, signal);
          throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 503);
        }
        if (!response.ok) {
          if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
            void response.body?.cancel().catch(() => {});
            return invalid();
          }
          const bytes = await readOriginalExportBody(response, 16_384, parent, signal);
          let value: unknown;
          try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
          throw new WorkspaceRequestError(record(value) && typeof value.code === 'string'
            && /^[A-Z][A-Z0-9_]{0,95}$/.test(value.code) ? value.code : 'WORKSPACE_UNAVAILABLE', response.status);
        }
        const length = response.headers.get('content-length');
        const exportLength = response.headers.get('x-jambo-finance-export-length');
        const cache = response.headers.get('cache-control')?.toLowerCase().split(',').map(value => value.trim()) ?? [];
        const vary = response.headers.get('vary')?.toLowerCase().split(',').map(value => value.trim()) ?? [];
        const csp = response.headers.get('content-security-policy')?.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ');
        if (response.redirected || response.status !== 200 || !response.body
          || response.headers.get('content-type')?.trim().toLowerCase() !== contentType
          || !admissionUuid(response.headers.get('x-jambo-finance-export-id'))
          || !/^attachment(?:\s*;|$)/i.test(response.headers.get('content-disposition') ?? '')
          || [length, exportLength].some(value => value !== null && (!/^\d+$/.test(value) || Number(value) !== sizeBytes))
          || !cache.includes('private') || !cache.includes('no-store') || cache.includes('public')
          || response.headers.get('x-content-type-options')?.trim().toLowerCase() !== 'nosniff'
          || response.headers.get('cross-origin-resource-policy')?.trim().toLowerCase() !== 'same-origin'
          || csp !== "default-src 'none'; sandbox" || ['cookie', 'origin', 'sec-fetch-site'].some(value => !vary.includes(value))) {
          void response.body?.cancel().catch(() => {});
          return invalid();
        }
        // Next may omit the transport length; the saved receipt always bounds
        // the actual stream and its exact length and digest still have to match.
        const bytes = await readOriginalExportBody(response, sizeBytes, parent, signal);
        if (bytes.length !== sizeBytes) return invalid();
        const digest = await duringPreview(crypto.subtle.digest('SHA-256', bytes), signal);
        if (Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('') !== sha256) return invalid();
        if (signal.aborted) previewAborted(parent, signal);
        if (admission !== checked) throw superseded();
        const extension = contentType === 'application/pdf' ? 'pdf' : contentType === 'image/jpeg' ? 'jpg' : 'png';
        return { blob: new Blob([bytes], { type: contentType }), fileName: `original-${versionId.toLowerCase()}.${extension}` };
      } catch (error) {
        if (signal.aborted) previewAborted(parent, signal);
        if (admission === checked && error instanceof WorkspaceRequestError && [401, 403, 409].includes(error.status)) admission = undefined;
        throw error;
      }
    },
  };
}

type Feedback = null | 'updated' | 'conflict' | 'uncertain';
type Result = Readonly<{ phase: 'loading' | 'ready' | 'denied' | 'error'; data: PreparationFacts | null;
  pending: PreparationFactAction['action'] | null; feedback: Feedback }>;
type Attempt = Readonly<{ body: RecordInput }>;
const attempts = new WeakMap<WorkspaceController, { scope: string; bySelection: Map<string, Attempt>;
  replacements?: Map<string, ReplacementAttempt> }>();
const loading: Result = { phase: 'loading', data: null, pending: null, feedback: null };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const instant = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const invalid = () => { throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502); };

type PreparationSourcePage = Readonly<{ document: GuidedDocumentReceipt; safety: IntakeDocumentSafety | null | undefined }>;
function samePreparationDocument(left: GuidedDocumentReceipt, right: GuidedDocumentReceipt) {
  return left.versionId === right.versionId && left.kind === right.kind && left.owner === right.owner
    && left.uploadedBy === right.uploadedBy && left.formNumber === right.formNumber && left.part === right.part
    && left.caption === right.caption && left.contentType === right.contentType
    && left.receipt.documentId === right.receipt.documentId && left.receipt.versionId === right.receipt.versionId
    && left.receipt.sha256 === right.receipt.sha256 && left.receipt.sizeBytes === right.receipt.sizeBytes
    && left.receipt.state === right.receipt.state && left.source?.type === right.source?.type
    && left.source?.record === right.source?.record && left.source?.id === right.source?.id && left.source?.personId === right.source?.personId;
}
function samePreparationSafety(left: IntakeDocumentSafety | null | undefined, right: IntakeDocumentSafety | null | undefined) {
  if (!left || !right) return left === right;
  return left.versionId === right.versionId && left.documentId === right.documentId && left.sha256 === right.sha256
    && left.sizeBytes === right.sizeBytes && left.current === right.current && left.status === right.status
    && left.reason === right.reason && left.checkedAt === right.checkedAt && (!left.preview || !right.preview
      ? left.preview === right.preview : left.preview.id === right.preview.id && left.preview.pageCount === right.preview.pageCount
        && left.preview.contentType === right.preview.contentType);
}
function preparationSourcePages(value: unknown): readonly PreparationSourcePage[] | null {
  if (!record(value) || !record(value.source) || !record(value.source.binding)) return null;
  const binding = value.source.binding;
  const anchorInput: unknown = [binding.document];
  if (!isGuidedDocumentReceipts(anchorInput)) return null;
  const [anchor] = anchorInput;
  const entries = Object.hasOwn(binding, 'pages') ? binding.pages : [{ document: anchor, safety: value.safety }];
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > guidedIntakeMaximumReceipts
    || entries.some(entry => !record(entry) || !Object.hasOwn(entry, 'document')
      || Object.keys(entry).some(key => key !== 'document' && key !== 'safety'))) return null;
  const documentInputs: unknown = entries.map(entry => entry.document);
  if (!isGuidedDocumentReceipts(documentInputs)) return null;
  const documents = documentInputs;
  const ordered = orderedGuidedW2FormFiles(documents);
  if (!ordered || ordered.some((document, index) => document !== documents[index]) || !samePreparationDocument(anchor, documents[0])
    || documents.some(document => document.owner !== 'primary' || document.formNumber !== binding.formNumber
      || document.source?.id !== binding.sourceId || document.source?.personId !== undefined)) return null;
  const pages: PreparationSourcePage[] = [];
  for (let index = 0; index < entries.length; index++) {
    const safety: unknown = entries[index].safety;
    if (safety !== undefined && safety !== null && (!isIntakeDocumentSafety([safety], [documents[index]])
      || (record(safety) && safety.status === 'safe' && safety.current !== true))) return null;
    pages.push({ document: documents[index], safety: safety as IntakeDocumentSafety | null | undefined });
  }
  if (value.safety !== undefined && value.safety !== null && !isIntakeDocumentSafety([value.safety], [anchor])) return null;
  if (!samePreparationSafety(pages[0].safety, value.safety as IntakeDocumentSafety | null | undefined)) return null;
  if (Object.hasOwn(binding, 'safety')) {
    if (binding.safety !== null && binding.safety !== undefined && !isIntakeDocumentSafety([binding.safety], [anchor])) return null;
    if (!samePreparationSafety(pages[0].safety, binding.safety as IntakeDocumentSafety | null | undefined)) return null;
  }
  return pages;
}

/** All selected uploads must have current trusted previews before any page is
 * offered. Each upload retains its own bounded rendered-page numbering. */
export function preparationPreviewPages(data: PreparationFacts): readonly Readonly<{ documentVersionId: string; previewId: string; page: number }>[] {
  const pages = preparationSourcePages(data);
  if (!pages || pages.some(({ safety }) => !safety || safety.status !== 'safe' || safety.current !== true || !safety.preview)) return [];
  return pages.flatMap(({ document, safety }) => Array.from({ length: safety!.preview!.pageCount }, (_, index) => ({
    documentVersionId: document.versionId, previewId: safety!.preview!.id, page: index + 1,
  })));
}

function validObservation(value: unknown): value is PreparationFactObservation {
  if (!record(value)) return false;
  if (value.state === 'amount') return Object.keys(value).length === 2 && typeof value.value === 'string'
    && /^(0|[1-9][0-9]{0,9})\.[0-9]{2}$/.test(value.value) && value.value !== '0.00';
  return Object.keys(value).length === 1 && ['printed-zero', 'blank', 'unreadable', 'unknown'].includes(String(value.state));
}
function validReadings(value: unknown): value is PreparationFactReadings {
  return record(value) && Object.keys(value).sort().join(',') === 'box1,box10,box2'
    && validObservation(value.box1) && validObservation(value.box2) && validObservation(value.box10);
}

/** Presentation readiness only. The Case service authorizes the exact approval. */
export function isPreparationReviewApprovable(data: PreparationFacts, admin: boolean) {
  const evidence = data.review?.current ? data.review.observations : null;
  if (!evidence || evidence.unresolvedConflicts.length) return false;
  const values = evidence.corrected ?? evidence.checked;
  const observedBox10 = admin && data.capabilities.canApproveObservedBox10 === true
    && data.review?.actorUserId === data.viewer.userId
    && (values.box10.state === 'amount' || values.box10.state === 'printed-zero');
  return validReadings(values) && ['amount', 'printed-zero'].includes(values.box1.state)
    && ['amount', 'printed-zero'].includes(values.box2.state)
    && (values.box10.state === 'blank' || observedBox10);
}

function validEvidence(value: unknown) {
  return record(value) && record(value.clientSupplied)
    && (value.clientSupplied.box1 === null || validObservation(value.clientSupplied.box1))
    && (value.simulatedExtraction === null || validReadings(value.simulatedExtraction)) && validReadings(value.checked)
    && (value.corrected === null || validReadings(value.corrected))
    && (value.correctionReason === null || typeof value.correctionReason === 'string')
    && Array.isArray(value.unresolvedConflicts) && value.unresolvedConflicts.every(field => ['box1', 'box2', 'box10'].includes(String(field)));
}
function readFacts(value: unknown, selection: PreparationFactsSelection): PreparationFacts {
  if (!record(value) || value.mode !== 'synthetic-rehearsal' || !hash(value.authorityToken) || !record(value.viewer)
    || typeof value.viewer.userId !== 'string' || typeof value.viewer.sessionId !== 'string'
    || !record(value.source) || !hash(value.source.token) || !record(value.source.binding)
    || !integer(value.revision) || !record(value.capabilities)) return invalid();
  const capabilities = value.capabilities;
  if (['canCheck', 'canCorrect', 'canApprove'].some(key => typeof capabilities[key] !== 'boolean')
    || (Object.hasOwn(capabilities, 'canRequestReplacement') && capabilities.canRequestReplacement !== true)
    || (Object.hasOwn(capabilities, 'canApproveObservedBox10') && capabilities.canApproveObservedBox10 !== true)) return invalid();
  const binding = value.source.binding;
  if (!validSelectionMetadata(selection) || binding.mode !== 'synthetic-rehearsal' || binding.taxFilingCaseId !== selection.taxFilingCaseId
    || binding.submissionId !== selection.submissionId || binding.sourceId !== selection.sourceId
    || binding.person !== 'primary' || binding.formNumber !== (selection.formNumber ?? 1) || !Number.isSafeInteger(binding.taxYear)
    || !record(binding.document) || binding.document.versionId !== selection.documentVersionId
    || !record(binding.proposals) || !record(binding.proposals.clientSupplied)
    || !(binding.proposals.clientSupplied.box1 === null || validObservation(binding.proposals.clientSupplied.box1))
    || !(binding.proposals.simulatedExtraction === null || validReadings(binding.proposals.simulatedExtraction))) return invalid();
  const pages = preparationSourcePages(value);
  if (!pages || selection.pageVersionIds !== undefined && (selection.pageVersionIds.length !== pages.length
    || selection.pageVersionIds.some((versionId, index) => versionId !== pages[index].document.versionId))) return invalid();
  if (value.review !== null) {
    const review = value.review;
    if (!record(review) || typeof review.id !== 'string' || !['check', 'correct', 'approve'].includes(String(review.action))
      || review.revision !== value.revision || !hash(review.sourceToken) || typeof review.current !== 'boolean'
      || typeof review.approved !== 'boolean' || review.current !== (review.sourceToken === value.source.token)
      || review.approved !== (review.action === 'approve' && review.current) || !validEvidence(review.observations)
      || typeof review.actorUserId !== 'string' || !instant(review.occurredAt)) return invalid();
  }
  return value as PreparationFacts;
}
function readReceipt(value: unknown, input: RecordInput): PreparationFactReceipt {
  if (!record(value) || value.mode !== 'synthetic-rehearsal' || !record(value.viewer)
    || value.viewer.userId !== input.expectedViewerUserId || value.viewer.sessionId !== input.expectedViewerSessionId
    || value.taxFilingCaseId !== input.taxFilingCaseId || value.requestId !== input.requestId
    || value.action !== input.action || value.sourceToken !== input.expectedSourceToken
    || value.revision !== input.expectedReviewRevision + 1 || typeof value.reviewId !== 'string' || !instant(value.recordedAt)) return invalid();
  return value as PreparationFactReceipt;
}
function assertReplacementReceipt(value: unknown, { input, part }: Pick<ReplacementAttempt, 'input' | 'part'>): PreparationFactReplacementRequestReceipt {
  if (!record(value) || !exactKeys(value, ['replacementRequestId', 'taxFilingCaseId', 'submissionId', 'sourceId',
    'formNumber', 'part', 'pageDocumentVersionId', 'requestedAt', 'status', 'workflowState'])
    || !admissionUuid(value.replacementRequestId) || value.taxFilingCaseId !== input.taxFilingCaseId
    || value.submissionId !== input.submissionId || value.sourceId !== input.sourceId
    || value.formNumber !== (input.formNumber ?? 1) || value.part !== part || value.pageDocumentVersionId !== input.pageDocumentVersionId
    || !instant(value.requestedAt) || new Date(value.requestedAt).toISOString() !== value.requestedAt
    || value.status !== 'requested' || value.workflowState !== 'CLIENT_ACTION_REQUIRED') return invalid();
  return { replacementRequestId: value.replacementRequestId, taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId,
    sourceId: input.sourceId, formNumber: input.formNumber ?? 1, part, pageDocumentVersionId: input.pageDocumentVersionId,
    requestedAt: value.requestedAt, status: 'requested', workflowState: 'CLIENT_ACTION_REQUIRED' };
}
function admissionScope(snapshot: ReturnType<WorkspaceController['getSnapshot']>) {
  const admission = snapshot.admission;
  return snapshot.phase === 'active' && snapshot.reauthenticationKey === null && admission
    ? JSON.stringify([admission.viewer.userId, admission.viewer.sessionId, admission.membership.revision, admission.sessionPolicy.signInId]) : null;
}
function current(controller: WorkspaceController, scope: string, epoch: number, signal: AbortSignal) {
  if (signal.aborted || document.hidden) return false;
  const session = controller.session.getSnapshot().phase;
  return (session === 'ready' || session === 'warning') && controller.getSnapshot().epoch === epoch
    && admissionScope(controller.getSnapshot()) === scope;
}
function admissionFailure(controller: WorkspaceController, error: unknown) {
  if (!(error instanceof WorkspaceRequestError)) return false;
  if (error.status === 401 || error.code === 'WORKSPACE_CHANGED' || isSessionPolicyReason(error.code)) {
    void controller.recheckSession(); return true;
  }
  if (error.status === 403 && error.code === 'WORKSPACE_REQUIRED') { controller.denied(); return true; }
  return false;
}

type CompletenessReview = Readonly<{ assignmentId: string; caseRevision: number; reviewToken: string;
  status: 'human-review-required' | 'human-review-complete' }>;
type QuoteTerms = Pick<PreparationQuoteReference, 'termsId' | 'termsSha256'> & Readonly<{ termsText: string }>;
type Pricing = Readonly<{ latestQuoteId: string | null; quote: CurrentPreparationQuote | null;
  currentTerms: QuoteTerms; canStart: boolean; directOffer: boolean }>;
type PricingOperation = 'proposePreparationQuote' | 'startPreparing';
type PricingCommand = Readonly<{ operation: 'proposePreparationQuote'; input: AttachmentInput & {
  requestId: string; expectedLatestQuoteId: string | null; amountCents: number;
  expectedTermsId: string; expectedTermsSha256: string };
  expectedKind: 'proposal' | 'founder-offer'; expectedRevision: number | null }
  | { operation: 'startPreparing'; input: ViewerInput & { requestId: string; assignmentId: string;
    expectedCaseRevision: number; expectedReviewToken: string; confirmed: true; quote: PreparationQuoteReference } }>;
type CompletenessState = Readonly<{ phase: 'ready'; review: CompletenessReview; pending?: boolean; uncertain?: boolean;
    pricing?: Pricing; pricingConfigured?: true }
  | { phase: 'pricing-retry'; operation: PricingOperation; pending?: boolean }
  | { phase: 'loading' | 'denied' | 'error' | 'pricing-changed' | 'started' }>;
const completenessClient = createWorkspaceClient(preparationEndpoint);
const pricingAttempts = new WeakMap<WorkspaceController, { scope: string; commands: Map<string, PricingCommand> }>();

function isQuoteReference(value: unknown): value is PreparationQuoteReference {
  return record(value) && exactKeys(value, ['quoteId', 'revision', 'amountCents', 'currency', 'termsId', 'termsSha256'])
    && admissionUuid(value.quoteId) && admissionUuid(value.termsId) && hash(value.termsSha256)
    && typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0
    && typeof value.amountCents === 'number' && Number.isSafeInteger(value.amountCents) && value.amountCents > 0
    && value.currency === 'USD';
}

function sameQuoteReference(expected: PreparationQuoteReference, actual: PreparationQuoteReference) {
  return (Object.keys(expected) as (keyof PreparationQuoteReference)[]).every(key => actual[key] === expected[key]);
}

function isQuoteTerms(value: unknown): value is QuoteTerms {
  return record(value) && exactKeys(value, ['termsId', 'termsText', 'termsSha256'])
    && admissionUuid(value.termsId) && hash(value.termsSha256) && typeof value.termsText === 'string'
    && Boolean(value.termsText.trim()) && value.termsText.isWellFormed() && !value.termsText.includes('\0');
}

function readPricing(value: unknown, readiness: unknown, directOffer: boolean): Pricing {
  if (!record(value) || !exactKeys(value, ['latestQuoteId', 'quote', 'currentTerms']) || !isQuoteTerms(value.currentTerms)
    || !(value.latestQuoteId === null || admissionUuid(value.latestQuoteId))) return invalid();
  const { quote, latestQuoteId, currentTerms } = value;
  if (quote !== null && (!record(quote) || !isQuoteReference(quote.reference) || quote.reference.quoteId !== latestQuoteId
    || quote.reference.termsId !== currentTerms.termsId || quote.reference.termsSha256 !== currentTerms.termsSha256
    || quote.termsText !== currentTerms.termsText
    || !(quote.state === 'proposed' && !directOffer && exactKeys(quote, ['reference', 'termsText', 'state'])
      || (quote.state === 'approved' || quote.state === 'accepted') && admissionUuid(quote.approvalId)
        && (directOffer ? quote.approvalId === quote.reference.quoteId : quote.approvalId !== quote.reference.quoteId)
        && exactKeys(quote, ['reference', 'termsText', 'state', 'approvalId'])))) return invalid();
  const currentQuote = quote as CurrentPreparationQuote | null;
  const reference = record(readiness) && readiness.canStart === true && isQuoteReference(readiness.quote) ? readiness.quote : null;
  const canStart = reference !== null && currentQuote?.state === 'accepted'
    && sameQuoteReference(reference, currentQuote.reference);
  return { latestQuoteId, quote: currentQuote, currentTerms, canStart: Boolean(canStart), directOffer };
}

function readSavedStart(value: unknown, input: Pick<SourceInput, 'taxFilingCaseId' | 'submissionId'>, assignmentId: string) {
  if (!record(value) || !exactKeys(value, ['taxFilingCaseId', 'submissionId', 'assignmentId', 'requestId',
    'caseRevision', 'workflowState', 'admittedAt', 'quoteId']) || value.taxFilingCaseId !== input.taxFilingCaseId
    || value.submissionId !== input.submissionId || value.assignmentId !== assignmentId
    || !admissionUuid(value.requestId) || !admissionUuid(value.quoteId) || value.workflowState !== 'PREP_IN_PROGRESS'
    || typeof value.caseRevision !== 'number' || !Number.isSafeInteger(value.caseRevision) || value.caseRevision < 1
    || !instant(value.admittedAt)) return invalid();
  return { assignmentId, requestId: value.requestId, quoteId: value.quoteId, caseRevision: value.caseRevision };
}

export function useOrdinaryPreparationCompleteness(selection: PreparationFactsSelection) {
  const { controller, state: workspace, locale } = useWorkspace();
  const scope = admissionScope(workspace), epoch = workspace.epoch;
  const viewer = workspace.admission?.viewer;
  const key = JSON.stringify([scope, epoch, locale, selection]);
  const selectionKey = preparationSelectionKey(selection);
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ key: string; state: CompletenessState }>();
  const active = useRef<AbortController | null>(null);
  const command = useRef<{ key: string; requestId: string } | null>(null);
  const writing = useRef(false);
  const state: CompletenessState = result?.key === key ? result.state : { phase: 'loading' };
  function reload() {
    const retained = pricingAttempts.get(controller);
    if (retained?.scope === scope && retained.commands.get(selectionKey)?.operation === 'proposePreparationQuote') return;
    active.current?.abort();
    command.current = null;
    setResult({ key, state: { phase: 'loading' } });
    setGeneration(value => value + 1);
  }
  useEffect(() => {
    if (!scope || !viewer) return;
    const abort = new AbortController();
    active.current = abort;
    if (pricingAttempts.get(controller)?.scope !== scope) pricingAttempts.delete(controller);
    async function read() {
      if (!current(controller, scope!, epoch, abort.signal)) return;
      const commands = pricingAttempts.get(controller)?.commands;
      const retained = commands?.get(selectionKey);
      if (retained?.operation === 'proposePreparationQuote') {
        setResult({ key, state: { phase: 'pricing-retry', operation: retained.operation } });
        return;
      }
      try {
        const input = { ...sourceInput(selection), expectedViewerUserId: viewer!.userId, expectedViewerSessionId: viewer!.sessionId };
        const reply = await completenessClient.request<unknown>('readFactsAdmission', input, abort.signal, locale);
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (!record(reply) || reply.mode !== 'ordinary' || reply.canAdmit !== false || !record(reply.viewer)
          || reply.viewer.userId !== viewer!.userId || reply.viewer.sessionId !== viewer!.sessionId
          || reply.taxFilingCaseId !== input.taxFilingCaseId || reply.submissionId !== input.submissionId
          || reply.sourceId !== input.sourceId || reply.documentVersionId !== input.documentVersionId
          || !admissionUuid(reply.assignmentId) || typeof reply.caseRevision !== 'number' || !Number.isSafeInteger(reply.caseRevision)
          || reply.caseRevision < 1 || !hash(reply.reviewToken)) return invalid();
        const readiness = reply.startReadiness;
        if (reply.status === 'preparation-started') {
          if (!record(readiness) || readiness.canStart !== false || !exactKeys(readiness, ['canStart'])) return invalid();
          const receipt = readSavedStart(reply.startReceipt, input, reply.assignmentId);
          if (receipt.caseRevision !== reply.caseRevision) return invalid();
          if (retained?.operation === 'startPreparing' && receipt.requestId === retained.input.requestId
            && (receipt.assignmentId !== retained.input.assignmentId || receipt.caseRevision !== retained.input.expectedCaseRevision + 1
              || receipt.quoteId !== retained.input.quote.quoteId)) return invalid();
          // The current saved state closes Start, including if another authorized tab completed it first.
          commands?.delete(selectionKey);
          setResult({ key, state: { phase: 'started' } });
          return;
        }
        if (reply.startReceipt !== undefined || (reply.status !== 'human-review-required' && reply.status !== 'human-review-complete')) return invalid();
        const review: CompletenessReview = { assignmentId: reply.assignmentId, caseRevision: reply.caseRevision,
          reviewToken: reply.reviewToken, status: reply.status };
        if (readiness !== undefined && (!record(readiness)
          || !(readiness.canStart === false && exactKeys(readiness, ['canStart'])
            || readiness.canStart === true && exactKeys(readiness, ['canStart', 'quote'])
              && isQuoteReference(readiness.quote) && review.status === 'human-review-complete'))) return invalid();
        let pricing: Pricing | undefined;
        if (readiness !== undefined && review.status === 'human-review-complete') {
          const quoteInput = { taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId,
            expectedViewerUserId: input.expectedViewerUserId, expectedViewerSessionId: input.expectedViewerSessionId };
          const value = await completenessClient.request<unknown>('readStaffPreparationQuote', quoteInput, abort.signal, locale);
          if (!current(controller, scope!, epoch, abort.signal)) return;
          pricing = readPricing(value, readiness, workspace.admission?.membership.role === 'admin');
        }
        if (retained?.operation === 'startPreparing') {
          const previous = retained.input;
          if (pricing?.canStart && pricing.quote?.state === 'accepted' && sameQuoteReference(previous.quote, pricing.quote.reference)
            && previous.assignmentId === review.assignmentId && previous.expectedCaseRevision === review.caseRevision
            && previous.expectedReviewToken === review.reviewToken) {
            setResult({ key, state: { phase: 'pricing-retry', operation: retained.operation } });
            return;
          }
          commands?.delete(selectionKey);
        }
        setResult({ key, state: { phase: 'ready', review, ...(readiness !== undefined ? { pricingConfigured: true } : {}),
          ...(pricing ? { pricing } : {}) } });
      } catch (error) {
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (error instanceof WorkspaceRequestError && error.status === 403) commands?.delete(selectionKey);
        if (admissionFailure(controller, error)) return;
        setResult({ key, state: { phase: error instanceof WorkspaceRequestError && error.status === 403 ? 'denied' : 'error' } });
      }
    }
    void read();
    return () => abort.abort();
  }, [controller, epoch, generation, key, locale, scope, selection, selectionKey, viewer, workspace.admission?.membership.role]);

  async function confirm() {
    const signal = active.current?.signal;
    if (!scope || !viewer || !signal || writing.current || !current(controller, scope, epoch, signal)
      || state.phase !== 'ready' || state.review.status !== 'human-review-required') return;
    const { review } = state;
    if (command.current?.key !== key) command.current = { key, requestId: crypto.randomUUID() };
    const { requestId } = command.current;
    writing.current = true;
    setResult({ key, state: { phase: 'ready', review, pending: true } });
    try {
      const input = { ...sourceInput(selection), expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId,
        requestId, assignmentId: review.assignmentId, expectedCaseRevision: review.caseRevision,
        expectedReviewToken: review.reviewToken, confirmed: true };
      const saved = await completenessClient.request<unknown>('confirmCompleteness', input, signal, locale);
      if (!current(controller, scope, epoch, signal)) return;
      if (!record(saved) || saved.mode !== 'ordinary' || saved.canAdmit !== false || saved.status !== 'human-review-complete'
        || saved.requestId !== requestId || saved.taxFilingCaseId !== input.taxFilingCaseId || saved.submissionId !== input.submissionId
        || saved.assignmentId !== review.assignmentId || !instant(saved.confirmedAt) || !record(saved.viewer)
        || saved.viewer.userId !== viewer.userId || saved.viewer.sessionId !== viewer.sessionId) return invalid();
      command.current = null;
      if (state.pricingConfigured) reload();
      else setResult({ key, state: { phase: 'ready', review: { ...review, caseRevision: input.expectedCaseRevision + 1,
        status: 'human-review-complete' } } });
    } catch (error) {
      if (!current(controller, scope, epoch, signal) || admissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError && error.status === 409) reload();
      else if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500) {
        setResult({ key, state: { phase: error.status === 403 ? 'denied' : 'error' } });
      } else setResult({ key, state: { ...state, pending: false, uncertain: true } });
    } finally { writing.current = false; }
  }

  async function submitPricing(attempt: PricingCommand) {
    const signal = active.current?.signal;
    if (!scope || !signal || writing.current || !current(controller, scope, epoch, signal)) return;
    let retained = pricingAttempts.get(controller);
    if (retained?.scope !== scope) {
      retained = { scope, commands: new Map() };
      pricingAttempts.set(controller, retained);
    }
    const previous = retained.commands.get(selectionKey);
    if (previous && previous !== attempt) return;
    retained.commands.set(selectionKey, attempt);
    writing.current = true;
    setResult({ key, state: { phase: 'pricing-retry', operation: attempt.operation, pending: true } });
    try {
      const saved = await completenessClient.request<unknown>(attempt.operation, attempt.input, signal, locale);
      if (!current(controller, scope, epoch, signal)) return;
      if (attempt.operation === 'proposePreparationQuote') {
        if (!record(saved) || !exactKeys(saved, ['eventId', 'kind', 'quoteRevision', 'recordedAt'])
          || !admissionUuid(saved.eventId) || saved.eventId === attempt.input.expectedLatestQuoteId
          || saved.kind !== attempt.expectedKind || !instant(saved.recordedAt)
          || typeof saved.quoteRevision !== 'number' || !Number.isSafeInteger(saved.quoteRevision) || saved.quoteRevision < 1
          || attempt.expectedRevision !== null && saved.quoteRevision !== attempt.expectedRevision) return invalid();
        retained.commands.delete(selectionKey);
        reload();
      } else {
        const { input } = attempt;
        const receipt = readSavedStart(saved, input, input.assignmentId);
        if (receipt.requestId !== input.requestId || receipt.caseRevision !== input.expectedCaseRevision + 1
          || receipt.quoteId !== input.quote.quoteId) return invalid();
        retained.commands.delete(selectionKey);
        setResult({ key, state: { phase: 'started' } });
      }
    } catch (error) {
      if (!current(controller, scope, epoch, signal)) return;
      if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500) {
        retained.commands.delete(selectionKey);
        if (admissionFailure(controller, error)) return;
        if (error.status === 409 && attempt.operation === 'proposePreparationQuote') {
          setResult({ key, state: { phase: 'pricing-changed' } });
        } else if (error.status === 409) reload();
        else setResult({ key, state: { phase: error.status === 403 ? 'denied' : 'error' } });
      } else setResult({ key, state: { phase: 'pricing-retry', operation: attempt.operation } });
    } finally { writing.current = false; }
  }

  const pricing = state.phase === 'ready' && state.review.status === 'human-review-complete' ? state.pricing : undefined;
  async function propose(amountCents: number) {
    if (!viewer || !pricing || !Number.isSafeInteger(amountCents) || amountCents < 1
      || pricing.quote?.reference.amountCents === amountCents) return;
    return submitPricing({ operation: 'proposePreparationQuote', expectedKind: pricing.directOffer ? 'founder-offer' : 'proposal',
      expectedRevision: pricing.quote ? pricing.quote.reference.revision + 1 : pricing.latestQuoteId === null ? 1 : null,
      input: { taxFilingCaseId: selection.taxFilingCaseId, submissionId: selection.submissionId,
        expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId, requestId: crypto.randomUUID(),
        expectedLatestQuoteId: pricing.latestQuoteId, amountCents, expectedTermsId: pricing.currentTerms.termsId,
        expectedTermsSha256: pricing.currentTerms.termsSha256 } });
  }
  async function start() {
    if (!viewer || state.phase !== 'ready' || !pricing?.canStart || pricing.quote?.state !== 'accepted') return;
    const { review } = state;
    return submitPricing({ operation: 'startPreparing', input: { ...sourceInput(selection),
      expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId, requestId: crypto.randomUUID(),
      assignmentId: review.assignmentId, expectedCaseRevision: review.caseRevision, expectedReviewToken: review.reviewToken,
      confirmed: true, quote: pricing.quote.reference } });
  }
  function retryPricing() {
    if (state.phase !== 'pricing-retry' || state.pending) return;
    const retained = pricingAttempts.get(controller);
    const attempt = retained?.scope === scope ? retained?.commands.get(selectionKey) : undefined;
    if (attempt) return submitPricing(attempt);
  }
  return { state, confirm, reload, propose, start, retryPricing };
}

export function usePreparationFacts(selection: PreparationFactsSelection, port: PreparationFactsPort) {
  const { controller, state: workspace, locale } = useWorkspace();
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId, formNumber = 1 } = selection;
  const key = preparationSelectionKey(selection);
  const scope = admissionScope(workspace), epoch = workspace.epoch;
  const userId = workspace.admission?.viewer.userId, sessionId = workspace.admission?.viewer.sessionId;
  const selectionValid = validSelectionMetadata(selection);
  const active = useRef<AbortController | null>(null), writing = useRef(false);
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ scope: string | null; epoch: number; key: string; locale: Locale; state: Result }>({ scope, epoch, key, locale, state: loading });
  const state: Result = scope && !selectionValid ? { ...loading, phase: 'error' }
    : scope && result.scope === scope && result.epoch === epoch && result.key === key && result.locale === locale ? result.state : loading;
  const [replacementAttempt, setReplacementAttempt] = useState<ReplacementAttempt | null>(null);
  const scopedReplacement = replacementAttempt && state.data && replacementAttempt.scope === scope && replacementAttempt.key === key
    && replacementAttempt.input.expectedSourceToken === state.data.source.token
    && replacementAttempt.authority === state.data.authorityToken ? replacementAttempt : null;
  const replacement = scopedReplacement?.phase === 'sending' && scopedReplacement.epoch !== epoch
    ? { ...scopedReplacement, phase: 'uncertain' as const } : scopedReplacement;
  const reload = useCallback((feedback: Feedback = null) => {
    active.current?.abort();
    setResult({ scope, epoch, key, locale, state: { ...loading, feedback } });
    setGeneration(previous => previous + 1);
  }, [epoch, key, locale, scope]);
  useEffect(() => {
    if (!scope || !userId || !sessionId || !selectionValid || port.mode !== 'synthetic-rehearsal') return;
    const abort = new AbortController(); active.current = abort;
    if (attempts.get(controller)?.scope !== scope) attempts.delete(controller);
    async function read() {
      if (!current(controller, scope!, epoch, abort.signal)) return;
      try {
        const data = readFacts(await port.read({ ...sourceInput(selection),
          expectedViewerUserId: userId!, expectedViewerSessionId: sessionId! }, abort.signal, locale),
        selection);
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (data.viewer.userId !== userId || data.viewer.sessionId !== sessionId) { void controller.recheckSession(); return; }
        const retained = attempts.get(controller);
        const uncertain = retained?.bySelection.has(key);
        setReplacementAttempt(retained?.replacements?.get(key) ?? null);
        setResult(previous => ({ scope, epoch, key, locale, state: { phase: 'ready', data, pending: null,
          feedback: uncertain ? 'uncertain' : previous.scope === scope && previous.epoch === epoch && previous.key === key && previous.locale === locale ? previous.state.feedback : null } }));
      } catch (error) {
        if (!current(controller, scope!, epoch, abort.signal) || admissionFailure(controller, error)) return;
        setResult({ scope, epoch, key, locale, state: { ...loading,
          phase: error instanceof WorkspaceRequestError && error.status === 403 ? 'denied' : 'error' } });
      }
    }
    queueMicrotask(() => { void read(); });
    return () => abort.abort();
  }, [controller, epoch, generation, key, locale, port, scope, selection, selectionValid, sessionId, userId]);

  async function send(body: RecordInput): Promise<'updated' | 'conflict' | 'uncertain' | undefined> {
    const signal = active.current?.signal;
    if (writing.current || !scope || !signal || !current(controller, scope, epoch, signal)) return;
    writing.current = true;
    setResult({ scope, epoch, key, locale, state: { ...state, pending: body.action, feedback: null } });
    try {
      readReceipt(await port.record(structuredClone(body), signal, locale), body);
      if (!current(controller, scope, epoch, signal)) return;
      attempts.get(controller)?.bySelection.delete(key); reload('updated'); return 'updated';
    } catch (error) {
      if (!current(controller, scope, epoch, signal)) return;
      if (error instanceof WorkspaceRequestError && error.status === 409) {
        attempts.get(controller)?.bySelection.delete(key); reload('conflict'); return 'conflict';
      }
      if (admissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500) {
        attempts.get(controller)?.bySelection.delete(key); reload('conflict'); return 'conflict';
      }
      setResult({ scope, epoch, key, locale, state: { ...state, pending: null, feedback: 'uncertain' } }); return 'uncertain';
    } finally { writing.current = false; }
  }
  async function perform(action: PreparationFactAction) {
    if (state.phase !== 'ready' || !state.data || !scope || !userId || !sessionId || state.feedback === 'uncertain' || replacement) return;
    const signal = active.current?.signal;
    if (writing.current || !signal || !current(controller, scope, epoch, signal)) return;
    const capability = action.action === 'check' ? 'canCheck' : action.action === 'correct' ? 'canCorrect' : 'canApprove';
    if (!state.data.capabilities[capability] || attempts.get(controller)?.bySelection.has(key)) return;
    if (!preparationPreviewPages(state.data).length) return;
    if (action.action === 'approve' && !isPreparationReviewApprovable(state.data, workspace.admission?.membership.role === 'admin')) return;
    if (action.action !== 'approve' && !validReadings(action.readings)) return;
    if (action.action === 'correct' && (!action.reason.trim() || action.reason.length > 1024)) return;
    const payload = action.action === 'approve' ? { action: action.action }
      : action.action === 'check' ? { action: action.action, readings: action.readings }
      : { action: action.action, readings: action.readings, reason: action.reason };
    const body: RecordInput = { ...sourceInput({ taxFilingCaseId, submissionId, sourceId, documentVersionId, formNumber }), ...payload,
      expectedViewerUserId: userId, expectedViewerSessionId: sessionId,
      requestId: crypto.randomUUID(), expectedSourceToken: state.data.source.token, expectedReviewRevision: state.data.revision };
    // Snapshot nested readings too: uncertain retries must never read edited form state.
    const frozen = structuredClone(body);
    let retained = attempts.get(controller);
    if (retained?.scope !== scope) { retained = { scope, bySelection: new Map() }; attempts.set(controller, retained); }
    retained.bySelection.set(key, { body: frozen });
    return send(frozen);
  }
  async function retryAction() {
    const retained = attempts.get(controller);
    if (retained?.scope !== scope) return;
    const attempt = retained.bySelection.get(key);
    if (attempt) return send(attempt.body);
  }
  const preview = useCallback(async (page: number, selectionSignal: AbortSignal): Promise<Blob | undefined> => {
    const signal = active.current && AbortSignal.any([active.current.signal, selectionSignal]);
    const pages = state.data ? preparationPreviewPages(state.data) : [];
    const selectedPage = Number.isSafeInteger(page) && page >= 1 ? pages[page - 1] : undefined;
    if (!scope || !signal || !current(controller, scope, epoch, signal) || state.phase !== 'ready'
      || !selectedPage) return;
    try {
      const blob = await port.preview({ caseId: taxFilingCaseId, versionId: documentVersionId,
        previewId: selectedPage.previewId, page: selectedPage.page,
        ...(selectedPage.documentVersionId !== documentVersionId ? { pageDocumentVersionId: selectedPage.documentVersionId } : {}) }, signal, locale);
      if (!current(controller, scope, epoch, signal)) return;
      if (!(blob instanceof Blob) || blob.type !== 'image/png' || blob.size < 1) return invalid();
      return blob;
    } catch (error) {
      if (!current(controller, scope, epoch, signal)) return;
      if (error instanceof WorkspaceRequestError && error.status === 409) { reload('conflict'); return; }
      if (admissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError && error.status === 403) { reload('conflict'); return; }
      throw error;
    }
  }, [controller, documentVersionId, epoch, locale, port, reload, scope, state.data, state.phase, taxFilingCaseId]);

  function replacementTarget(page: number) {
    const data = state.data;
    if (!port.requestReplacement || state.phase !== 'ready' || data?.capabilities.canRequestReplacement !== true
      || !Number.isSafeInteger(page) || page < 1 || page > 20) return;
    const preview = preparationPreviewPages(data)[page - 1];
    const selected = preview && preparationSourcePages(data)?.find(({ document }) => document.versionId === preview.documentVersionId);
    if (selected?.safety?.preview?.pageCount !== 1) return;
    const { document } = selected;
    if (document.part !== `page-${page}` && !(document.part === 'whole' && page === 1)) return;
    return document;
  }
  async function sendReplacement(attempt: ReplacementAttempt) {
    const signal = active.current?.signal;
    if (!signal || !port.requestReplacement || writing.current || !scope || !current(controller, scope, epoch, signal)
      || state.pending || state.feedback === 'uncertain') return;
    writing.current = true;
    const sending = { ...attempt, epoch, phase: 'sending' as const };
    let retained = attempts.get(controller);
    if (retained?.scope !== scope) { retained = { scope, bySelection: new Map() }; attempts.set(controller, retained); }
    const replacements = retained.replacements ??= new Map();
    // If the view goes away before receiving the response, keep the exact
    // request for a later explicit retry under the same admitted selection.
    replacements.set(key, { ...sending, phase: 'uncertain' });
    setReplacementAttempt(sending);
    try {
      assertReplacementReceipt(await port.requestReplacement(structuredClone(attempt.input), signal, locale), attempt);
      if (current(controller, scope, epoch, signal)) {
        const confirmed = { ...sending, phase: 'requested' as const };
        replacements.set(key, confirmed);
        setReplacementAttempt(confirmed);
      }
    } catch (error) {
      if (!current(controller, scope, epoch, signal) || admissionFailure(controller, error)) return;
      const rejected = error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500 && error.status !== 429;
      if (rejected) replacements.delete(key);
      setReplacementAttempt({ ...sending, phase: rejected ? 'changed' : 'uncertain' });
    } finally { writing.current = false; }
  }
  async function requestPageReplacement(page: number, instruction: string) {
    const target = replacementTarget(page), data = state.data;
    const text = instruction.trim();
    if (replacement || !target || !data || !scope || !userId || !sessionId || !validReplacementInstruction(text)) return;
    const input: ReplacementInput = { ...sourceInput(selection), pageDocumentVersionId: target.versionId,
      expectedSourceToken: data.source.token, expectedViewerUserId: userId, expectedViewerSessionId: sessionId,
      instruction: text, requestId: crypto.randomUUID() };
    await sendReplacement({ scope, key, epoch, input, part: target.part, page, authority: data.authorityToken, phase: 'sending' });
  }
  async function retryReplacement() {
    if (replacement?.phase !== 'uncertain' || replacementTarget(replacement.page)?.versionId !== replacement.input.pageDocumentVersionId) return;
    await sendReplacement(replacement);
  }
  return { state, perform, retryAction, preview, replacementTarget, requestPageReplacement, replacement, retryReplacement,
    retry: () => { if (!writing.current) reload(); } };
}

type AdmissionFeedback = null | 'uncertain' | 'changed' | 'admitted';
type AdmissionState = Readonly<{ phase: 'loading' | 'ready' | 'error' | 'denied';
  data: PreparationFactsAdmission | null; pending: boolean; feedback: AdmissionFeedback }>;
const admissionLoading: AdmissionState = { phase: 'loading', data: null, pending: false, feedback: null };
const admissionAttempts = new WeakMap<WorkspaceController, { scope: string; bySelection: Map<string, AdmissionInput> }>();
const admissionUuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
function readFactsAdmission(value: unknown, selection: PreparationFactsSelection): PreparationFactsAdmission {
  if (!record(value) || !exactKeys(value, ['mode', 'viewer', 'taxFilingCaseId', 'submissionId', 'sourceId',
    'documentVersionId', 'status', 'canAdmit', 'expectedReviewToken', 'sourceToken', 'assignmentId'])
    || value.mode !== 'synthetic-rehearsal' || !record(value.viewer) || !exactKeys(value.viewer, ['userId', 'sessionId'])
    || typeof value.viewer.userId !== 'string' || !value.viewer.userId || typeof value.viewer.sessionId !== 'string' || !value.viewer.sessionId
    || value.taxFilingCaseId !== selection.taxFilingCaseId || value.submissionId !== selection.submissionId
    || value.sourceId !== selection.sourceId || value.documentVersionId !== selection.documentVersionId
    || !hash(value.expectedReviewToken) || !hash(value.sourceToken)
    || !(value.status === 'ready-to-admit' && value.canAdmit === true && value.assignmentId === null
      || value.status === 'admitted' && value.canAdmit === false && admissionUuid(value.assignmentId))) return invalid();
  return value as PreparationFactsAdmission;
}
function readFactsAdmissionReceipt(value: unknown, input: AdmissionInput): PreparationFactsAdmissionReceipt {
  if (!record(value) || !exactKeys(value, ['mode', 'viewer', 'taxFilingCaseId', 'submissionId', 'requestId',
    'assignmentId', 'admittedAt', 'workflowState']) || value.mode !== 'synthetic-rehearsal'
    || !record(value.viewer) || !exactKeys(value.viewer, ['userId', 'sessionId'])
    || value.viewer.userId !== input.expectedViewerUserId || value.viewer.sessionId !== input.expectedViewerSessionId
    || value.taxFilingCaseId !== input.taxFilingCaseId || value.submissionId !== input.submissionId
    || value.requestId !== input.requestId || !admissionUuid(value.assignmentId) || !instant(value.admittedAt)
    || new Date(value.admittedAt).toISOString() !== value.admittedAt || value.workflowState !== 'PREP_IN_PROGRESS') return invalid();
  return value as PreparationFactsAdmissionReceipt;
}

/** A readiness read never starts preparation. Only the explicit confirmation
 * sends a command; an uncertain command must obtain its own exact receipt. */
export function usePreparationFactsAdmission(selection: PreparationFactsSelection, port: PreparationFactsAdmissionPort) {
  const { controller, state: workspace, locale } = useWorkspace();
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId, formNumber = 1 } = selection;
  const key = preparationSelectionKey(selection);
  const scope = admissionScope(workspace), epoch = workspace.epoch;
  const userId = workspace.admission?.viewer.userId, sessionId = workspace.admission?.viewer.sessionId;
  const selectionValid = validSelectionMetadata(selection);
  const active = useRef<AbortController | null>(null), writing = useRef(false);
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ scope: string | null; epoch: number; key: string; locale: Locale; state: AdmissionState }>(
    { scope, epoch, key, locale, state: admissionLoading });
  const state: AdmissionState = scope && !selectionValid ? { ...admissionLoading, phase: 'error' }
    : scope && result.scope === scope && result.epoch === epoch && result.key === key && result.locale === locale
    ? result.state : admissionLoading;
  const reload = useCallback((feedback: AdmissionFeedback = null) => {
    active.current?.abort();
    setResult({ scope, epoch, key, locale, state: { ...admissionLoading, feedback } });
    setGeneration(previous => previous + 1);
  }, [epoch, key, locale, scope]);
  useEffect(() => {
    if (!scope || !userId || !sessionId || !selectionValid || port.mode !== 'synthetic-rehearsal') return;
    const abort = new AbortController(); active.current = abort;
    if (admissionAttempts.get(controller)?.scope !== scope) admissionAttempts.delete(controller);
    async function read() {
      if (!current(controller, scope!, epoch, abort.signal)) return;
      try {
        const data = readFactsAdmission(await port.readAdmission({ ...sourceInput(selection),
          expectedViewerUserId: userId!, expectedViewerSessionId: sessionId! }, abort.signal, locale),
        selection);
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (data.viewer.userId !== userId || data.viewer.sessionId !== sessionId) { void controller.recheckSession(); return; }
        const uncertain = admissionAttempts.get(controller)?.bySelection.has(key);
        setResult(previous => ({ scope, epoch, key, locale, state: { phase: 'ready', data, pending: false,
          // An admitted status is not the receipt for an outstanding command.
          feedback: uncertain ? 'uncertain' : previous.scope === scope && previous.epoch === epoch
            && previous.key === key && previous.locale === locale ? previous.state.feedback : null } }));
      } catch (error) {
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (error instanceof WorkspaceRequestError && error.status === 409) {
          admissionAttempts.get(controller)?.bySelection.delete(key);
          setResult({ scope, epoch, key, locale, state: { ...admissionLoading, phase: 'error', feedback: 'changed' } }); return;
        }
        if (admissionFailure(controller, error)) return;
        setResult({ scope, epoch, key, locale, state: { ...admissionLoading,
          phase: error instanceof WorkspaceRequestError && error.status === 403 ? 'denied' : 'error' } });
      }
    }
    queueMicrotask(() => { void read(); });
    return () => abort.abort();
  }, [controller, epoch, generation, key, locale, port, scope, selection, selectionValid, sessionId, userId]);
  async function send(body: AdmissionInput): Promise<'admitted' | 'changed' | 'uncertain' | undefined> {
    const signal = active.current?.signal;
    if (writing.current || !scope || !signal || !current(controller, scope, epoch, signal)) return;
    writing.current = true;
    setResult({ scope, epoch, key, locale, state: { ...state, pending: true, feedback: null } });
    try {
      const receipt = readFactsAdmissionReceipt(await port.admit(structuredClone(body), signal, locale), body);
      if (!current(controller, scope, epoch, signal)) return;
      admissionAttempts.get(controller)?.bySelection.delete(key);
      // Only this exact acknowledged command may derive the admitted state.
      // The facts editor still performs its own current authorized source read.
      const data: PreparationFactsAdmission = { mode: 'synthetic-rehearsal', viewer: receipt.viewer,
        taxFilingCaseId: body.taxFilingCaseId, submissionId: body.submissionId, sourceId: body.sourceId,
        documentVersionId: body.documentVersionId, status: 'admitted', canAdmit: false,
        expectedReviewToken: body.expectedReviewToken, sourceToken: body.expectedSourceToken, assignmentId: receipt.assignmentId };
      setResult({ scope, epoch, key, locale, state: { phase: 'ready', data, pending: false, feedback: 'admitted' } });
      return 'admitted';
    } catch (error) {
      if (!current(controller, scope, epoch, signal)) return;
      if (error instanceof WorkspaceRequestError && error.status === 409) {
        admissionAttempts.get(controller)?.bySelection.delete(key); reload('changed'); return 'changed';
      }
      if (admissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500) {
        // A current denial is not the ACK of a prior uncertain attempt. Keep
        // its identity if permission is restored; no denied UI can resend it.
        setResult({ scope, epoch, key, locale, state: { ...admissionLoading,
          phase: error.status === 403 ? 'denied' : 'error' } }); return;
      }
      setResult({ scope, epoch, key, locale, state: { ...state, pending: false, feedback: 'uncertain' } }); return 'uncertain';
    } finally { writing.current = false; }
  }
  async function start() {
    const signal = active.current?.signal;
    if (writing.current || !scope || !userId || !sessionId || !signal || !current(controller, scope, epoch, signal)
      || state.phase !== 'ready' || !state.data || !state.data.canAdmit || state.data.status !== 'ready-to-admit'
      || state.feedback === 'uncertain' || admissionAttempts.get(controller)?.bySelection.has(key)) return;
    const body: AdmissionInput = { ...sourceInput({ taxFilingCaseId, submissionId, sourceId, documentVersionId, formNumber }),
      expectedViewerUserId: userId, expectedViewerSessionId: sessionId, requestId: crypto.randomUUID(),
      expectedReviewToken: state.data.expectedReviewToken, expectedSourceToken: state.data.sourceToken, confirmed: true };
    let retained = admissionAttempts.get(controller);
    if (retained?.scope !== scope) { retained = { scope, bySelection: new Map() }; admissionAttempts.set(controller, retained); }
    retained.bySelection.set(key, structuredClone(body));
    return send(body);
  }
  async function retryAction() {
    const retained = admissionAttempts.get(controller);
    if (retained?.scope !== scope) return;
    const body = retained.bySelection.get(key);
    if (body) return send(body);
  }
  return { state, start, retryAction, retry: () => { if (!writing.current) reload(); } };
}
