import { isAPIError } from 'better-auth/api';
import { validateResourceRequest } from '@/configuration/authentication-access';
import { privateJson } from '@/server/authentication/session-policy-handler';
import { listStaffIntakeSubmissions, listStaffIntakeSubmissionsPage, readStaffIntakeSubmission } from '@/server/tax-filing-cases/intake-submissions';
import { readRequestBody } from '@/server/tax-filing-cases/request';
import { getStaffIntakeSubmissionPolicy } from '@/server/tax-filing-cases/staff-intake-submission-policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const timing = process.env.NODE_ENV === 'development' ? { enteredAt: performance.now() } : undefined;
  const fail = (code: string, status: number) => privateJson({ code }, status);
  const admitted = validateResourceRequest(request);
  if (!admitted) return fail('FORBIDDEN', 403);
  const url = new URL(admitted.url);
  if (url.pathname !== '/api/staff/intake-submissions' || url.search || url.hash) return fail('INVALID_REQUEST', 400);
  try {
    const policy = getStaffIntakeSubmissionPolicy(url.origin);
    if (!policy) return fail('FORBIDDEN', 403);
    if (admitted.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (admitted.headers.get('content-encoding') ?? 'identity') !== 'identity') return fail('INVALID_REQUEST', 415);
    const length = admitted.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > 2048)) return fail('INVALID_REQUEST', 413);
    const body = await readRequestBody(admitted, 2048);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('INVALID_REQUEST', 400);
    const payload = body as { operation?: unknown; input?: unknown };
    if (Object.keys(payload).sort().join(',') !== 'input,operation'
      || !['list', 'listPage', 'read'].includes(payload.operation as string)) return fail('INVALID_REQUEST', 400);
    const respond = async () => {
      admitted.signal.throwIfAborted();
      const operation = payload.operation === 'list' ? listStaffIntakeSubmissions
        : payload.operation === 'listPage' ? listStaffIntakeSubmissionsPage : readStaffIntakeSubmission;
      const data = await operation(new Headers(admitted.headers), payload.input, policy);
      admitted.signal.throwIfAborted();
      return privateJson({ data });
    };
    if (process.env.NODE_ENV === 'development' && payload.operation === 'read') {
      const { traceAuthRequest } = await import('@/server/authentication/database-trace');
      return await traceAuthRequest('staff_intake', respond, timing);
    }
    return await respond();
  } catch (error) {
    if (isAPIError(error) && [400,401,403,409].includes(error.statusCode)) {
      return fail(error.statusCode === 401 ? 'UNAUTHORIZED' : error.statusCode === 403 ? 'FORBIDDEN'
        : error.statusCode === 409 ? 'WORKSPACE_CHANGED' : 'INVALID_REQUEST', error.statusCode);
    }
    return fail('WORKSPACE_UNAVAILABLE', 503);
  }
}
