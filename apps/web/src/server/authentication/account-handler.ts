import 'server-only';

import { isAPIError } from 'better-auth/api';
import { traceAuthRequest } from './database-trace';
import { lockAccountSession, readAccountSessionStatus, readOwnAccountProfile, recordAccountSessionActivity } from './own-account';
import { createSessionPolicyRequestHandler, isSameOriginRequest, privateJson } from './session-policy-handler';

/** The configured-origin route imports this private facade only after admission. */
export async function handleAccountRequest(request: Request, options: { origin: string }): Promise<Response> {
  const sessionHandler = createSessionPolicyRequestHandler({
    origin: options.origin,
    paths: { status: '/api/account/session/status', activity: '/api/account/session/activity', lock: '/api/account/session/lock' },
    services: { status: readAccountSessionStatus, activity: recordAccountSessionActivity, lock: lockAccountSession },
  });
  const url = new URL(request.url);
  if (url.pathname === '/api/account/session/activity' && request.method === 'POST') {
    return traceAuthRequest('heartbeat', () => sessionHandler(request));
  }
  if (url.pathname !== '/api/account/profile') return sessionHandler(request);
  if (!isSameOriginRequest(request, new URL(options.origin))) return privateJson({ code: 'FORBIDDEN' }, 403);
  if (url.search || url.hash) return privateJson({ code: 'INVALID_REQUEST' }, 400);
  if (request.method !== 'GET') return privateJson({ code: 'INVALID_REQUEST' }, 405);
  try {
    request.signal.throwIfAborted();
    const profile = await readOwnAccountProfile(new Headers(request.headers));
    request.signal.throwIfAborted();
    return privateJson(profile);
  } catch (error) {
    if (isAPIError(error)) {
      if (error.statusCode === 401) return privateJson({ code: 'SESSION_REQUIRED' }, 401);
      if (error.statusCode === 403) return privateJson({ code: 'FORBIDDEN' }, 403);
    }
    return privateJson({ code: 'ACCOUNT_UNAVAILABLE' }, 503);
  }
}
