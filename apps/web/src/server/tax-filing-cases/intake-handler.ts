import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { IntakeErrorCode, IntakeOperation } from '../../features/client-account/intake-contracts';
import { isSameOriginRequest, privateJson } from '../authentication/session-policy-handler';
import { admitOwnIntake } from './intake-admission';
import { createOrResumeOwnIntake, listOwnIntakeDrafts, openOwnIntake, readOwnIntake, saveOwnIntake } from './intake';
import { readRequestBody } from './request';

const maximumBodyBytes = 2_048;
const operations = { list: listOwnIntakeDrafts, admit: admitOwnIntake, open: openOwnIntake, read: readOwnIntake,
  'create-or-resume': createOrResumeOwnIntake, save: saveOwnIntake };
const conflictCodes: readonly IntakeErrorCode[] = ['INTAKE_SELECTION_REQUIRED', 'INTAKE_CHANGED', 'REQUEST_KEY_REUSED'];
const failure = (code: IntakeErrorCode, status: number) => privateJson({ code }, status);

/** The mounted route admits the configured public origin before importing this
 * private transport. Services own every native-identity and resource decision. */
export function createIntakeRequestHandler(options: { origin: string }) {
  const location = new URL(options.origin);
  if (location.origin !== options.origin || !['http:', 'https:'].includes(location.protocol)) throw new Error('An exact origin is required.');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!isSameOriginRequest(request, location)) return failure('FORBIDDEN', 403);
    if (url.pathname !== '/api/account/intake') return failure('INVALID_REQUEST', 404);
    if (url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure('INVALID_REQUEST', 413);
    let value: unknown;
    try { value = await readRequestBody(request, maximumBodyBytes); } catch { return failure('INVALID_REQUEST', 400); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('INVALID_REQUEST', 400);
    const payload = value as Record<string, unknown>;
    if (Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'operation') || !Object.hasOwn(payload, 'input')
      || typeof payload.operation !== 'string' || !Object.hasOwn(operations, payload.operation)) return failure('INVALID_REQUEST', 400);
    try {
      request.signal.throwIfAborted();
      const headers = new Headers(request.headers);
      const result = payload.operation === 'admit'
        ? await admitOwnIntake(headers, payload.input, request.signal)
        : await operations[payload.operation as IntakeOperation](headers, payload.input);
      request.signal.throwIfAborted();
      return privateJson({ data: result });
    } catch (error) {
      if (isAPIError(error)) {
        if (error.statusCode === 401) return failure('UNAUTHORIZED', 401);
        if (error.statusCode === 403) return failure('FORBIDDEN', 403);
        if (error.statusCode === 400) return failure('INVALID_REQUEST', 400);
        if (error.statusCode === 409 && conflictCodes.includes(error.body?.code as IntakeErrorCode)) {
          return failure(error.body?.code as IntakeErrorCode, 409);
        }
      }
      return failure('INTAKE_UNAVAILABLE', 503);
    }
  };
}
