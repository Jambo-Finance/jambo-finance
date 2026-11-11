import type { AccountProfile } from '../authentication/account-contract';

export class AccountRequestError extends Error {
  constructor(public readonly code: string, public readonly statusCode: number) {
    super('The account request could not be confirmed.');
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
const text = (value: unknown, maximum = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum;
const date = (value: unknown) => text(value, 40) && Number.isFinite(Date.parse(value));

/** Reject unknown fields instead of publishing an expanded native credential DTO. */
export function readAccountProfile(value: unknown): AccountProfile {
  if (!record(value) || !exact(value, ['viewer', 'account', 'security', 'session'])) throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
  const { viewer, account, security, session } = value;
  if (!record(viewer) || !exact(viewer, ['userId', 'sessionId']) || !text(viewer.userId) || !text(viewer.sessionId)
    || !record(account) || !exact(account, ['id', 'name', 'email', 'emailVerified'])
    || account.id !== viewer.userId || typeof account.name !== 'string' || account.name.length > 4096
    || !text(account.email) || account.emailVerified !== true
    || !record(security) || !exact(security, ['authenticator', 'recoveryCodesSaved', 'hasPasskey'])
    || security.authenticator !== 'verified' || security.recoveryCodesSaved !== true || typeof security.hasPasskey !== 'boolean'
    || !record(session) || !exact(session, ['state', 'policy', 'reason', 'signInId', 'revision', 'serverNow', 'warningAt', 'idleExpiresAt', 'absoluteExpiresAt'])
    || !['active', 'warning'].includes(String(session.state)) || !['admin', 'client', 'staff'].includes(String(session.policy))
    || session.reason !== null || !text(session.signInId) || !text(session.revision)
    || !date(session.serverNow) || !date(session.warningAt) || !date(session.idleExpiresAt) || !date(session.absoluteExpiresAt)
    || Date.parse(session.serverNow as string) >= Math.min(Date.parse(session.idleExpiresAt as string), Date.parse(session.absoluteExpiresAt as string))
    || Date.parse(session.warningAt as string) > Date.parse(session.idleExpiresAt as string)) {
    throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
  }
  return Object.freeze({ viewer: Object.freeze(viewer), account: Object.freeze(account),
    security: Object.freeze(security), session: Object.freeze(session) }) as AccountProfile;
}

export async function readAccountJson(endpoint: string, signal?: AbortSignal, maximumBytes = 16_384): Promise<unknown> {
  const deadline = AbortSignal.timeout(15_000);
  const current = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: current,
      headers: { accept: 'application/json' } });
    if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
      throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = []; let length = 0;
    try {
      while (true) {
        current.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > maximumBytes) throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
        chunks.push(chunk.value);
      }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    current.throwIfAborted();
    if (!response.ok) {
      const code = record(value) && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.code)
        ? value.code : 'ACCOUNT_UNAVAILABLE';
      throw new AccountRequestError(code, response.status);
    }
    return value;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AccountRequestError) throw error;
    throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 503);
  }
}

export function createAccountClient(endpoint = '/api/account/profile') {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) throw new Error('An exact same-origin account endpoint is required.');
  return { async profile(signal?: AbortSignal): Promise<AccountProfile> {
    return readAccountProfile(await readAccountJson(endpoint, signal));
  } };
}
export type AccountClient = ReturnType<typeof createAccountClient>;
