import type { IdentityClient, IdentityErrorCode, IdentityStatusResult } from './contracts';
import { validConfirmPracticeAuthorization, validPracticeAnswer, validPracticeReview, validPracticeAuthorizationResult, validPracticeAuthorizationStatus,
  validReadPracticeAuthorization, validPracticeAuthorizationExpected, type PracticeAuthorizationClient } from './practice-authorization-contracts';

const caseIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const states = new Set(['not-submitted', 'pending', 'corrections-requested', 'approved']);
const codes = new Set<IdentityErrorCode>(['UNAUTHORIZED', 'FORBIDDEN', 'INVALID_REQUEST',
  'IDENTITY_CHANGED', 'IDENTITY_COLLECTION_UNAVAILABLE', 'IDENTITY_UNAVAILABLE',
  'PRACTICE_AUTHORIZATION_CHANGED', 'PRACTICE_AUTHORIZATION_UNAVAILABLE', 'REQUEST_KEY_REUSED']);
const maximumBytes = 32_768;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => object(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value: unknown, maximum = 256) => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum;
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;

export function validIdentityStatus(value: unknown): value is IdentityStatusResult {
  if (!exact(value, ['viewerUserId', 'taxFilingCaseId', 'taxYear', 'subjectId', 'inputRevision', 'state',
    'submission', 'collectionEnabled', 'taxDocumentUploadEnabled'])
    || !text(value.viewerUserId) || typeof value.taxFilingCaseId !== 'string' || !caseIdPattern.test(value.taxFilingCaseId)
    || typeof value.taxYear !== 'number' || !Number.isInteger(value.taxYear) || value.taxYear < 1900 || value.taxYear > 9999
    || !(value.subjectId === null || text(value.subjectId)) || !revision(value.inputRevision)
    || typeof value.state !== 'string' || !states.has(value.state)
    || typeof value.collectionEnabled !== 'boolean' || typeof value.taxDocumentUploadEnabled !== 'boolean'
    || value.taxDocumentUploadEnabled && value.state !== 'approved') return false;
  if (value.submission === null) return value.state === 'not-submitted';
  const submitted = value.submission;
  return value.state !== 'not-submitted' && value.subjectId !== null
    && exact(submitted, ['id', 'revision', 'submittedAt', 'correctionReason'])
    && text(submitted.id) && revision(submitted.revision) && submitted.revision > 0
    && typeof submitted.submittedAt === 'string' && submitted.submittedAt.length <= 40
    && /^\d{4}-\d{2}-\d{2}T/.test(submitted.submittedAt) && Number.isFinite(Date.parse(submitted.submittedAt))
    && (submitted.correctionReason === null || text(submitted.correctionReason, 4000));
}

export class IdentityRequestError extends Error {
  constructor(readonly code: IdentityErrorCode, readonly statusCode: number) { super('Identity status request failed.'); }
}
const fallback = (status: number): IdentityErrorCode => status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN'
  : status === 409 ? 'IDENTITY_CHANGED' : status >= 400 && status < 500 ? 'INVALID_REQUEST' : 'IDENTITY_UNAVAILABLE';

async function during<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

type IdentityClientOptions = { fetch?: typeof fetch; timeoutMilliseconds?: number };

/** Shared bounded JSON reader. No method accepts identity inputs or files. */
export function createIdentityJsonRequest(options: IdentityClientOptions, maximumResponseBytes = maximumBytes) {
  const transport = options.fetch ?? fetch;
  const timeout = options.timeoutMilliseconds ?? 15_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw new Error('A bounded identity deadline is required.');
  return async (path: string, parent: AbortSignal, body?: string): Promise<unknown> => {
    parent.throwIfAborted();
    if (body !== undefined && new TextEncoder().encode(body).length > 8_192) throw new IdentityRequestError('INVALID_REQUEST', 413);
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)]);
    let outgoing: Promise<Response> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      outgoing = transport(path, {
        method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body }), signal,
      });
      const response = await during(outgoing, signal);
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        throw new IdentityRequestError(fallback(response.status), response.status);
      }
      if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
        void response.body?.cancel().catch(() => {}); throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
      }
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumResponseBytes)) {
        void response.body.cancel().catch(() => {}); throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
      }
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) {
        const chunk = await during(reader.read(), signal);
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maximumResponseBytes) throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
        chunks.push(chunk.value);
      }
      const joined = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.length; }
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined));
      if (signal.aborted) throw signal.reason;
      if (!response.ok) {
        const code = object(value) && typeof value.code === 'string' && codes.has(value.code as IdentityErrorCode)
          ? value.code as IdentityErrorCode : fallback(response.status);
        throw new IdentityRequestError(code, response.status);
      }
      return value;
    } catch (error) {
      if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      if (error instanceof IdentityRequestError) throw error;
      throw new IdentityRequestError('IDENTITY_UNAVAILABLE', signal.aborted ? 503 : 502);
    } finally {
      if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      else void outgoing?.then(response => response.body?.cancel()).catch(() => {});
    }
  };
}

/** Ordinary Identity status remains GET-only and has no collection method. */
export function createIdentityClient(options: IdentityClientOptions = {}): IdentityClient {
  const request = createIdentityJsonRequest(options);
  return { async read(taxFilingCaseId, parent) {
    parent.throwIfAborted();
    if (!caseIdPattern.test(taxFilingCaseId)) throw new IdentityRequestError('INVALID_REQUEST', 400);
    const value = await request(`/api/account/identity-review?${new URLSearchParams({ taxFilingCaseId })}`, parent);
    if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    if (!exact(value, ['data']) || !validIdentityStatus(value.data)) throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
    return value.data;
  } };
}

/** The explicit marker selects the server's separately gated practice parser. */
export function createPracticeAuthorizationClient(options: IdentityClientOptions = {}): PracticeAuthorizationClient {
  const request = createIdentityJsonRequest(options, 65_536);
  const path = '/api/account/identity-review?practice=authorization';
  return {
    async read(input, signal) {
      if (!validReadPracticeAuthorization(input)) throw new IdentityRequestError('INVALID_REQUEST', 400);
      const value = await request(path, signal, JSON.stringify({ operation: 'read', input }));
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      if (!exact(value, ['data']) || !validPracticeAuthorizationStatus(value.data)) {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      }
      return value.data;
    },
    async saveDetails(input, signal) {
      if (!exact(input, ['entry', 'expected', 'details']) || !validReadPracticeAuthorization(input.entry)
        || !validPracticeAuthorizationExpected(input.expected)
        || !exact(input.details, ['ssn', 'birthDate', 'street', 'city', 'state', 'zip', 'idPdf'])) {
        throw new IdentityRequestError('INVALID_REQUEST', 400);
      }
      const value = await request(path, signal, JSON.stringify({ operation: 'save-filing-details', input }));
      if (!exact(value, ['data']) || !validPracticeAuthorizationStatus(value.data) || value.data.verification?.step !== 'review') {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      }
      return value.data;
    },
    async review(input, signal) {
      if (!validPracticeReview(input)) throw new IdentityRequestError('INVALID_REQUEST', 400);
      const value = await request(path, signal, JSON.stringify({ operation: 'review', input }));
      if (!exact(value, ['data']) || !validPracticeAuthorizationStatus(value.data) || !value.data.verification) {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      }
      return value.data;
    },
    async verify(input, signal) {
      if (!validPracticeAnswer(input)) throw new IdentityRequestError('INVALID_REQUEST', 400);
      const value = await request(path, signal, JSON.stringify({ operation: 'verify', input }));
      if (!exact(value, ['data']) || !validPracticeAuthorizationStatus(value.data) || !value.data.verification) {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      }
      return value.data;
    },
    async confirm(input, signal) {
      if (!validConfirmPracticeAuthorization(input)) throw new IdentityRequestError('INVALID_REQUEST', 400);
      const value = await request(path, signal, JSON.stringify({ operation: 'confirm', input }));
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      if (!exact(value, ['data']) || !validPracticeAuthorizationResult(value.data)) {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      }
      return value.data;
    },
  };
}
