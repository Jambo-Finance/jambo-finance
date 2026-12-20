import { isAPIError } from 'better-auth/api';
import { validateResourceRequest } from '@/configuration/authentication-access';
import { privateJson } from '@/server/authentication/session-policy-handler';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';
import { readRequestBody } from '@/server/tax-filing-cases/request';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!isLocalPreparationPilotEnabled() || !process.env.JAMBO_LOCAL_PRACTICE_SIGNING
    || process.env.NEXT_PUBLIC_JAMBO_LOCAL_SIGNING !== 'fictional') return privateJson({ code: 'UNAVAILABLE' }, 404);
  const admitted = validateResourceRequest(request);
  if (!admitted) return privateJson({ code: 'FORBIDDEN' }, 403);
  const url = new URL(admitted.url);
  if (url.pathname !== '/api/practice-signing' || url.search || url.hash
    || admitted.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
    || (admitted.headers.get('content-encoding') ?? 'identity') !== 'identity') return privateJson({ code: 'INVALID_REQUEST' }, 400);
  let body: unknown;
  // Allow the signed page context plus up to 500 multilingual characters.
  try { body = await readRequestBody(admitted, 3072); } catch { return privateJson({ code: 'INVALID_REQUEST' }, 400); }
  try {
    const { localPracticeSigning } = await import('@/server/identity-review/practice-signing');
    const result = await localPracticeSigning(admitted.headers, body, admitted.signal);
    if (!('bytes' in result) || !result.bytes) return privateJson({ data: result.data });
    const name = result.operation === 'return' ? 'reviewed-return' : result.operation === 'form' ? 'unsigned-form-8879'
      : result.operation === 'pdf' ? 'form-8879' : 'audit';
    const bodyBytes = new Uint8Array(result.bytes);
    result.bytes.fill(0);
    return new Response(bodyBytes, { headers: {
      'Cache-Control': 'private, no-store', Vary: 'Accept, Cookie, Origin, Sec-Fetch-Site', 'X-Content-Type-Options': 'nosniff',
      'Content-Type': result.preview ? 'image/png' : 'application/pdf', 'Content-Length': String(bodyBytes.length),
      'Content-Disposition': result.preview ? 'inline' : 'inline; filename="fictional-' + name + '.pdf"',
    } });
  } catch (error) {
    if (isAPIError(error)) {
      if (error.statusCode === 400) return privateJson({ code: 'INVALID_REQUEST' }, 400);
      if (error.statusCode === 401) return privateJson({ code: 'UNAUTHORIZED' }, 401);
      if (error.statusCode === 403) return privateJson({ code: 'FORBIDDEN' }, 403);
      if (error.statusCode === 409) return privateJson({ code: 'IDENTITY_CHANGED' }, 409);
    }
    return privateJson({ code: 'IDENTITY_UNAVAILABLE' }, 503);
  }
}
