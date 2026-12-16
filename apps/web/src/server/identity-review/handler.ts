import 'server-only';

import { isAPIError } from 'better-auth/api';
import { isSameOriginRequest, privateJson } from '../authentication/session-policy-handler';
import { readRequestBody } from '../tax-filing-cases/request';
import { identityReviewService } from './services';
import type { createPracticeAuthorizationService } from './practice-authorization';

const maximumBodyBytes = 8192;
const failure = (code: string, status: number) => privateJson({ code }, status);
type Services = typeof identityReviewService;
type PracticeServices = Pick<ReturnType<typeof createPracticeAuthorizationService>,
  'readOwnPracticeAuthorizationEntry' | 'saveFilingDetails' | 'acknowledgePracticeReview' | 'answerPracticeQuiz' | 'confirmOwnPracticeAuthorization'>;

/** Transport is bounded and same-origin; services still resolve the actual
 * native session and own every case/reviewer decision. No capability in a JSON
 * body, route render or queue row authorizes a protected operation. */
export function createIdentityRequestHandler(options: { origin: string; audience: 'client' | 'reviewer'; services?: Services;
  getPracticeServices?: () => Promise<PracticeServices | undefined> }) {
  const location = new URL(options.origin), services = options.services ?? identityReviewService;
  if (location.origin !== options.origin || !['http:', 'https:'].includes(location.protocol)) throw new Error('An exact origin is required.');
  const path = options.audience === 'client' ? '/api/account/identity-review' : '/api/staff/identity-review';
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!isSameOriginRequest(request, location)) return failure('FORBIDDEN', 403);
    if (url.pathname !== path) return failure('INVALID_REQUEST', 404);
    if (url.hash) return failure('INVALID_REQUEST', 400);
    try {
      request.signal.throwIfAborted();
      const practiceMode = url.searchParams.has('practice');
      let practice: PracticeServices | undefined;
      if (practiceMode) {
        if (options.audience !== 'client' || request.method !== 'POST'
          || [...url.searchParams].length !== 1 || url.searchParams.get('practice') !== 'authorization') return failure('INVALID_REQUEST', 400);
        // This exact parser is admitted by the separate local pilot before any
        // body read. Ordinary disabled name/DOB submissions keep their gate.
        practice = await options.getPracticeServices?.();
        request.signal.throwIfAborted();
        if (!practice) return failure('PRACTICE_AUTHORIZATION_UNAVAILABLE', 503);
      }
      if (!practiceMode && request.method === 'GET') {
        if (options.audience === 'reviewer') {
          if (url.search) return failure('INVALID_REQUEST', 400);
          const data = await services.listIdentityReviews(new Headers(request.headers));
          request.signal.throwIfAborted();
          return privateJson({ data });
        }
        const pairs = [...url.searchParams];
        if (pairs.length !== 1 || pairs[0][0] !== 'taxFilingCaseId') return failure('INVALID_REQUEST', 400);
        const data = await services.readOwnIdentityAccess(new Headers(request.headers), { taxFilingCaseId: pairs[0][1] });
        request.signal.throwIfAborted();
        return privateJson({ data });
      }
      if (request.method !== 'POST' || !practiceMode && url.search) return failure('INVALID_REQUEST', 405);
      // The default app adapter is closed. In particular, do not consume a
      // name/DOB payload into a disabled collection endpoint or quarantine it.
      if (!practiceMode && options.audience === 'client' && !await services.collectionReady()) return failure('IDENTITY_COLLECTION_UNAVAILABLE', 503);
      if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
        || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
      const length = request.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure('INVALID_REQUEST', 413);
      let body: unknown;
      try { body = await readRequestBody(request, maximumBodyBytes); } catch { return failure('INVALID_REQUEST', 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return failure('INVALID_REQUEST', 400);
      const envelope = body as Record<string, unknown>;
      if (Object.keys(envelope).length !== 2 || typeof envelope.operation !== 'string' || !Object.hasOwn(envelope, 'input')) return failure('INVALID_REQUEST', 400);
      const operations = practice ? {
        'save-filing-details': practice.saveFilingDetails,
        read: practice.readOwnPracticeAuthorizationEntry, review: practice.acknowledgePracticeReview, verify: practice.answerPracticeQuiz,
        confirm: practice.confirmOwnPracticeAuthorization,
      } : options.audience === 'client' ? {
        'bind-self': services.bindOwnTaxpayer, submit: services.submitOwnIdentity,
      } : {
        read: services.readIdentityReview, claim: services.claimIdentityReview,
        release: services.releaseIdentityReview, decide: services.decideIdentityReview,
      };
      if (!Object.hasOwn(operations, envelope.operation)) return failure('INVALID_REQUEST', 400);
      const operation = operations[envelope.operation as keyof typeof operations];
      if (!operation) return failure('INVALID_REQUEST', 400);
      request.signal.throwIfAborted();
      const data = await operation(new Headers(request.headers), envelope.input);
      request.signal.throwIfAborted();
      return privateJson({ data });
    } catch (error) {
      if (isAPIError(error)) {
        if (error.statusCode === 401) return failure('UNAUTHORIZED', 401);
        if (error.statusCode === 403) return failure('FORBIDDEN', 403);
        if (error.statusCode === 400) return failure('INVALID_REQUEST', 400);
        if (error.statusCode === 409) return failure(error.body?.code === 'REQUEST_KEY_REUSED' ? 'REQUEST_KEY_REUSED'
          : url.searchParams.has('practice') ? 'PRACTICE_AUTHORIZATION_CHANGED' : 'IDENTITY_CHANGED', 409);
        if (error.body?.code === 'IDENTITY_COLLECTION_UNAVAILABLE') return failure('IDENTITY_COLLECTION_UNAVAILABLE', 503);
      }
      return failure('IDENTITY_UNAVAILABLE', 503);
    }
  };
}
