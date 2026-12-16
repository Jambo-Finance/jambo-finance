import 'server-only';

import { isAPIError } from 'better-auth/api';
import { validateResourceRequest } from '../../configuration/authentication-access';
import { privateJson } from '../authentication/session-policy-handler';
import { getIntakeMockConfiguration } from './intake-mock-runtime';
import { listMockSpousePermissionRequests, listMockSpousePermissionRequestsPage, readMockSpousePermissionRequest, recordMockSpousePermission } from './intake-spouse-permissions';
import { readRequestBody } from './request';

const fail = (code: string, status: number) => privateJson({ code }, status);
const operations = { list: listMockSpousePermissionRequests, listPage: listMockSpousePermissionRequestsPage,
  read: readMockSpousePermissionRequest, record: recordMockSpousePermission };

/** Native Admin admission and an explicit case review grant are checked inside
 * each service transaction. This route cannot create accounts or real consent. */
export async function handleIntakeSpousePermissions(request: Request): Promise<Response> {
  if (request.method !== 'POST') return fail('INVALID_REQUEST', 405);
  const admitted = validateResourceRequest(request);
  if (!admitted) return fail('FORBIDDEN', 403);
  const url = new URL(admitted.url);
  if (url.pathname !== '/api/staff/intake-spouse-permissions' || url.search || url.hash) return fail('INVALID_REQUEST', 400);
  const configuration = getIntakeMockConfiguration();
  if (!configuration) return fail('FORBIDDEN', 403);
  if (admitted.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || (admitted.headers.get('content-encoding') ?? 'identity') !== 'identity') return fail('INVALID_REQUEST', 415);
  const length = admitted.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > 3072)) return fail('INVALID_REQUEST', 413);
  try {
    admitted.signal.throwIfAborted();
    const body = await readRequestBody(admitted, 3072);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('INVALID_REQUEST', 400);
    const input = body as { operation?: unknown; input?: unknown };
    if (Object.keys(input).sort().join(',') !== 'input,operation' || typeof input.operation !== 'string'
      || !Object.hasOwn(operations, input.operation)) return fail('INVALID_REQUEST', 400);
    const data = await operations[input.operation as keyof typeof operations](new Headers(admitted.headers), input.input,
      { mockCaseIds: configuration.caseIds });
    admitted.signal.throwIfAborted();
    return privateJson({ data });
  } catch (error) {
    if (isAPIError(error) && [400,401,403,409].includes(error.statusCode)) return fail(error.statusCode === 401 ? 'UNAUTHORIZED'
      : error.statusCode === 403 ? 'FORBIDDEN' : error.statusCode === 409 ? 'INTAKE_CHANGED' : 'INVALID_REQUEST', error.statusCode);
    return fail('WORKSPACE_UNAVAILABLE', 503);
  }
}
