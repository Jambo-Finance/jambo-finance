import 'server-only';

import { readOwnDashboard } from './own-dashboard';
import { isSameOriginRequest, privateJson } from './session-policy-handler';

export async function handleDashboardRequest(request: Request, options: { origin: string }): Promise<Response> {
  if (!isSameOriginRequest(request, new URL(options.origin))) return privateJson({ code: 'FORBIDDEN' }, 403);
  try {
    request.signal.throwIfAborted();
    const dashboard = await readOwnDashboard(new Headers(request.headers), request.signal, options.origin);
    request.signal.throwIfAborted();
    return privateJson(dashboard);
  } catch {
    return privateJson({ code: 'ACCOUNT_UNAVAILABLE' }, 503);
  }
}
