import 'server-only';

import { isAPIError } from 'better-auth/api';
import { Buffer } from 'node:buffer';
import { readRequestBody } from '../tax-filing-cases/request';
import { engineeringHealthScope } from './health-contracts';

const pathname = '/api/staff-workspace/engineering-settings';
const maximumBodyBytes = 4096;
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin, Sec-Fetch-Site' };
const operations = ['readHealth'] as const;
type Operation = typeof operations[number];
type NamedService = (headers: Headers, input: unknown) => Promise<unknown>;

export type EngineeringSettingsRequestHandlerOptions = {
  origin: string;
  readHealth?: NamedService;
};

const safeErrorStatuses = new Set([400, 401, 403, 409, 429]);
const safeErrorCodes = new Set([
  'INVALID_REQUEST', 'FORBIDDEN', 'UNAUTHORIZED', 'SESSION_REQUIRED', 'SESSION_POLICY_REQUIRED',
  'SESSION_LOCKED', 'SESSION_IDLE_EXPIRED', 'SESSION_ABSOLUTE_EXPIRED', 'ACCOUNT_SETUP_REQUIRED',
  'SESSION_FACTOR_REQUIRED', 'SESSION_FACTOR_CHANGED', 'RECOVERY_SESSION_RESTRICTED', 'STEP_UP_REQUIRED',
  'SESSION_POLICY_CHANGED', 'SESSION_CHANGED', 'WORKSPACE_REQUIRED', 'WORKSPACE_ADMIN_REQUIRED',
  'WORKSPACE_CHANGED', 'ENGINEERING_SETTINGS_CHANGED', 'ENGINEERING_SETTINGS_CONFIRMATION_REQUIRED',
  'ENGINEERING_SETTINGS_STRONG_SIGN_IN_REQUIRED', 'REQUEST_KEY_REUSED', 'RATE_LIMITED', 'TOO_MANY_REQUESTS',
]);

function failure(code: string, status: number): Response {
  return Response.json({ code }, { status, headers });
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).sort().join(',') === keys.sort().join(',');
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.trim() === value
    && value.length > 0 && !value.includes('\0') && Buffer.byteLength(value) <= 256;
}
function validInput(value: unknown, operation: Operation): value is Record<string, unknown> & {
  scope: string; expectedViewer: { userId: string; sessionId: string };
} {
  if (!object(value) || !object(value.expectedViewer)
    || !exactKeys(value.expectedViewer, ['userId', 'sessionId'])
    || !identifier(value.expectedViewer.userId) || !identifier(value.expectedViewer.sessionId)) return false;
  return operation === 'readHealth' && value.scope === engineeringHealthScope
    && exactKeys(value, ['scope', 'expectedViewer']);
}

/** The transport admits the configured ingress first. These fixed operations
 * retain their owning services' native identity, Admin and domain checks. */
export function createEngineeringSettingsRequestHandler(options: EngineeringSettingsRequestHandlerOptions) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || !['http:', 'https:'].includes(origin.protocol)) {
    throw new Error('Exact engineering settings origin required.');
  }
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin.origin || request.headers.get('host') !== origin.host
      || request.headers.get('origin') !== origin.origin
      || request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin') {
      return failure('FORBIDDEN', 403);
    }
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (url.pathname !== pathname || url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure('INVALID_REQUEST', 413);
    let body: unknown;
    try { body = await readRequestBody(request, maximumBodyBytes); }
    catch { return failure('INVALID_REQUEST', 400); }
    if (!object(body) || !exactKeys(body, ['operation', 'input'])
      || !operations.includes(body.operation as Operation)) return failure('INVALID_REQUEST', 400);
    const operation = body.operation as Operation;
    const input = body.input;
    if (!validInput(input, operation)) return failure('INVALID_REQUEST', 400);
    try {
      request.signal.throwIfAborted();
      const run = options.readHealth ?? (await import('./health')).readEngineeringHealth
      const data = await run(new Headers(request.headers), input);
      if (!object(data) || data.scope !== input.scope || !object(data.viewer)
        || data.viewer.userId !== input.expectedViewer.userId || data.viewer.sessionId !== input.expectedViewer.sessionId) {
        return failure('ENGINEERING_SETTINGS_UNAVAILABLE', 503);
      }
      request.signal.throwIfAborted();
      return Response.json({ data }, { headers });
    } catch (error) {
      if (isAPIError(error) && safeErrorStatuses.has(error.statusCode)
        && typeof error.body?.code === 'string' && safeErrorCodes.has(error.body.code)) {
        return failure(error.body.code, error.statusCode);
      }
      return failure('ENGINEERING_SETTINGS_UNAVAILABLE', 503);
    }
  };
}
