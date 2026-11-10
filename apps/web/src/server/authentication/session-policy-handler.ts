import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { SessionActivityInput, SessionLockInput, SessionPolicyStatus } from '../../features/authentication/session-policy-contract';

const maximumBytes = 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function privateJson(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    Vary: 'Cookie, Origin, Sec-Fetch-Site',
  } });
}
const failure = (code: string, status: number) => privateJson({ code }, status);

/** The host first validates/restores its configured public URL and forwarding. */
export function isSameOriginRequest(request: Request, location: URL): boolean {
  const url = new URL(request.url), origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  const safeRead = request.method === 'GET' && origin === null && site === 'same-origin';
  return url.origin === location.origin && request.headers.get('host') === location.host
    && (origin === location.origin || safeRead) && (site === null || site === 'same-origin');
}

async function input(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('INVALID_BODY');
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const consume = async () => {
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maximumBytes) throw new Error('INVALID_BODY');
        chunks.push(part.value);
      }
      request.signal.throwIfAborted();
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    };
    return await Promise.race([consume(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { void reader.cancel().catch(() => {}); reject(new Error('INVALID_BODY')); }, 5_000);
    })]);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Shared bounded transport. Trusted services own identity/policy; callers never
 * select an audience or authorize a protected resource through request fields. */
export function createSessionPolicyRequestHandler(options: {
  origin: string;
  authorize?: (headers: Headers) => Promise<void>;
  paths: { status: string; activity: string; lock: string };
  services: {
    status: (headers: Headers) => Promise<SessionPolicyStatus>;
    activity: (headers: Headers, input: SessionActivityInput) => Promise<SessionPolicyStatus>;
    lock: (headers: Headers, input: SessionLockInput) => Promise<SessionPolicyStatus>;
  };
}) {
  const location = new URL(options.origin);
  if (location.origin !== options.origin || !['https:', 'http:'].includes(location.protocol)
    || Object.values(options.services).length !== 3 || Object.values(options.services).some(service => typeof service !== 'function')
    || (options.authorize !== undefined && typeof options.authorize !== 'function')) {
    throw new Error('An exact origin and session services are required.');
  }
  const paths = options.paths;
  if (new Set(Object.values(paths)).size !== 3 || Object.values(paths).some(path =>
    !/^\/api\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(path))) {
    throw new Error('Three distinct absolute session paths are required.');
  }
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!isSameOriginRequest(request, location)) return failure('FORBIDDEN', 403);
    if (url.search || url.hash) return failure('INVALID_REQUEST', 400);
    const action = url.pathname === paths.status ? 'status'
      : url.pathname === paths.activity ? 'activity' : url.pathname === paths.lock ? 'lock' : null;
    if (!action) return failure('INVALID_REQUEST', 404);
    if (request.method !== (action === 'status' ? 'GET' : 'POST')) return failure('INVALID_REQUEST', 405);
    let fields: Record<string, unknown> = {};
    if (action !== 'status') {
      if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
        || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
      const length = request.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure('INVALID_REQUEST', 413);
      let value: unknown;
      try { value = await input(request); } catch { return failure('INVALID_REQUEST', 400); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('INVALID_REQUEST', 400);
      fields = value as Record<string, unknown>;
      const names = action === 'activity' ? ['signInId', 'revision'] : ['signInId'];
      if (Object.keys(fields).length !== names.length
        || names.some(name => typeof fields[name] !== 'string' || !uuid.test(fields[name] as string))) return failure('INVALID_REQUEST', 400);
    }
    try {
      request.signal.throwIfAborted();
      const headers = new Headers(request.headers);
      await options.authorize?.(headers);
      request.signal.throwIfAborted();
      return privateJson(action === 'status' ? await options.services.status(headers)
        : action === 'activity' ? await options.services.activity(headers, {
          signInId: fields.signInId as string, revision: fields.revision as string,
        }) : await options.services.lock(headers, { signInId: fields.signInId as string }));
    } catch (error) {
      if (isAPIError(error)) {
        if (error.statusCode === 401) return failure('SESSION_REQUIRED', 401);
        if (error.statusCode === 403) return failure('FORBIDDEN', 403);
        if (error.statusCode === 409) return failure('SESSION_POLICY_CHANGED', 409);
        if (error.statusCode === 400) return failure('INVALID_REQUEST', 400);
      }
      return failure('SESSION_POLICY_UNAVAILABLE', 503);
    }
  };
}
