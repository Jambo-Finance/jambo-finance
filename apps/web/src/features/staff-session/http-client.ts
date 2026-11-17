import type { SessionPolicyReason, SessionPolicyStatus } from '../authentication/session-policy-contract';
import type { AccountSessionPort, StaffSessionPort } from './controller';

const states = ['signed-out', 'unavailable', 'setup-required', 'recovery-restricted',
  'reauthentication-required', 'locked', 'active', 'warning'] as const;
const reasons: readonly SessionPolicyReason[] = ['SESSION_REQUIRED', 'SESSION_POLICY_REQUIRED', 'SESSION_LOCKED',
  'SESSION_IDLE_EXPIRED', 'SESSION_ABSOLUTE_EXPIRED', 'ACCOUNT_SETUP_REQUIRED', 'SESSION_FACTOR_REQUIRED',
  'SESSION_FACTOR_CHANGED', 'RECOVERY_SESSION_RESTRICTED', 'STEP_UP_REQUIRED', 'SESSION_POLICY_CHANGED', 'SESSION_POLICY_UNAVAILABLE'];
const keys = ['state', 'policy', 'reason', 'signInId', 'revision', 'serverNow', 'warningAt', 'idleExpiresAt', 'absoluteExpiresAt'];
const group = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const date = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));

export function isSessionPolicyReason(value: unknown): value is SessionPolicyReason {
  return reasons.some(reason => reason === value);
}

function requestFailed(statusCode: number) {
  return Object.assign(new Error('Session policy request failed.'), { statusCode });
}
function safeStatus(value: unknown, acceptClient: boolean): SessionPolicyStatus {
  if (!record(value) || Object.keys(value).length !== keys.length || Object.keys(value).some((key) => !keys.includes(key))
    || !states.includes(value.state as typeof states[number]) || (!['admin', 'staff'].includes(String(value.policy)) && !(acceptClient && value.policy === 'client'))
    || !(value.reason === null || isSessionPolicyReason(value.reason))
    || !(value.signInId === null || typeof value.signInId === 'string' && group.test(value.signInId))
    || !(value.revision === null || typeof value.revision === 'string' && group.test(value.revision))
    || ['serverNow', 'warningAt', 'idleExpiresAt', 'absoluteExpiresAt'].some((key) => value[key] !== null && !date(value[key]))) {
    throw requestFailed(502);
  }
  if (value.state === 'active' || value.state === 'warning') {
    if (!value.signInId || !value.revision || value.reason !== null
      || ['serverNow', 'warningAt', 'idleExpiresAt', 'absoluteExpiresAt'].some((key) => !date(value[key]))
      || Date.parse(value.serverNow as string) >= Math.min(Date.parse(value.idleExpiresAt as string), Date.parse(value.absoluteExpiresAt as string))
      || Date.parse(value.warningAt as string) > Date.parse(value.idleExpiresAt as string)) throw requestFailed(502);
  }
  return Object.freeze({ ...value }) as SessionPolicyStatus;
}

export function readStaffSessionStatus(value: unknown): SessionPolicyStatus {
  return safeStatus(value, false);
}

export function readAccountSessionStatus(value: unknown): SessionPolicyStatus {
  return safeStatus(value, true);
}

/** Same-origin browser transport. The cookie is the caller identity. */
function createSessionHttpPort(base: string, acceptClient: boolean): AccountSessionPort {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(base)) throw new Error('The session policy endpoint must be a same-origin absolute path.');
  async function request(operation: 'status' | 'activity' | 'lock', input: object | undefined, signal: AbortSignal) {
    let response: Response;
    try {
      response = await fetch(`${base}/${operation}`, { method: operation === 'status' ? 'GET' : 'POST',
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: input ? { accept: 'application/json', 'content-type': 'application/json' } : { accept: 'application/json' },
        ...(input ? { body: JSON.stringify(input) } : {}) });
    } catch {
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      throw requestFailed(503);
    }
    if (!response.ok) throw requestFailed(response.status);
    if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw requestFailed(502);
    let value: unknown;
    try { value = await response.json(); }
    catch {
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      throw requestFailed(502);
    }
    return safeStatus(value, acceptClient);
  }
  return { status: (signal) => request('status', undefined, signal),
    activity: ({ signInId, revision }, signal) => request('activity', { signInId, revision }, signal),
    lock: ({ signInId }, signal) => request('lock', { signInId }, signal) };
}

export function createStaffSessionHttpPort(base = '/api/session-policy'): StaffSessionPort {
  return createSessionHttpPort(base, false);
}

export function createAccountSessionHttpPort(base = '/api/account/session'): AccountSessionPort {
  return createSessionHttpPort(base, true);
}
