import 'server-only';

import { isAPIError } from 'better-auth/api';
import { and, asc, eq, gt } from 'drizzle-orm';
import { passkey, user } from '../../database/authentication';
import { passkeyEnrollmentHeaders } from '../../features/authentication/passkey-enrollment-contract';
import {
  isPasskeyId, maximumPasskeyNameLength, passkeyPageSize,
  passkeyRemovalSignalHeader, passkeyRemovalSignalRequest,
  type PasskeyManagementViewer, type PasskeyMutationReceipt, type PasskeyPage, type SavedPasskey,
} from '../../features/authentication/passkey-management-contract';
import { getDatabase } from '../database';
import { selectAccountSessionPolicy } from './account-session-policy';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { capturePasskeyRemovalSignal } from './passkey-operations';
import { recheckSavedPasskeyListAccess } from './session-access';
import { getAuthentication } from './server';

export type PasskeyManagementErrorCode = 'SESSION_REQUIRED' | 'SESSION_CHANGED' | 'FRESH_SIGN_IN_REQUIRED'
  | 'FORBIDDEN' | 'PASSKEY_NOT_FOUND' | 'INVALID_REQUEST' | 'PASSKEY_MANAGEMENT_UNAVAILABLE' | 'RATE_LIMITED';

/** Fixed public classifications only; no native message or database parameters. */
export class PasskeyManagementError extends Error {
  constructor(
    public readonly code: PasskeyManagementErrorCode,
    public readonly statusCode: number,
    public readonly retryAfterSeconds?: number,
  ) { super('The passkey request could not be confirmed.'); }
}

const unavailable = () => new PasskeyManagementError('PASSKEY_MANAGEMENT_UNAVAILABLE', 503);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function expectedViewer(headers: Headers): PasskeyManagementViewer {
  const userId = headers.get(passkeyEnrollmentHeaders.userId);
  const sessionId = headers.get(passkeyEnrollmentHeaders.sessionId);
  if (!userId?.trim() || !sessionId?.trim() || userId.length > 512 || sessionId.length > 512) {
    throw new PasskeyManagementError('INVALID_REQUEST', 400);
  }
  return Object.freeze({ userId, sessionId });
}

function requireViewer(binding: CurrentSessionBinding, expected: PasskeyManagementViewer): void {
  if (binding.userId !== expected.userId || binding.sessionId !== expected.sessionId) {
    throw new PasskeyManagementError('SESSION_CHANGED', 409);
  }
}

function classify(status: number, code: unknown, retryAfterSeconds?: number): PasskeyManagementError {
  if (status === 429) return new PasskeyManagementError('RATE_LIMITED', 429, retryAfterSeconds);
  if (code === 'SESSION_CHANGED' || status === 409) return new PasskeyManagementError('SESSION_CHANGED', 409);
  if (code === 'FRESH_SIGN_IN_REQUIRED') return new PasskeyManagementError('FRESH_SIGN_IN_REQUIRED', 401);
  // Native ownership failures deliberately do not distinguish another account's key.
  if (code === 'PASSKEY_NOT_FOUND' || code === 'YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY' || status === 404) {
    return new PasskeyManagementError('PASSKEY_NOT_FOUND', 404);
  }
  if (status === 401 || status === 403) return new PasskeyManagementError('SESSION_REQUIRED', 401);
  if (status >= 400 && status < 500) return new PasskeyManagementError('INVALID_REQUEST', 400);
  return unavailable();
}

function safeFailure(error: unknown): PasskeyManagementError {
  if (error instanceof PasskeyManagementError) return error;
  if (isAPIError(error)) return classify(error.statusCode, error.body?.code);
  return unavailable();
}

function displayPasskey(row: { id: string; name: string | null; createdAt: Date | null }): SavedPasskey {
  if (!isPasskeyId(row.id) || (row.name !== null && typeof row.name !== 'string')
    || (row.createdAt !== null && (!(row.createdAt instanceof Date) || !Number.isFinite(row.createdAt.getTime())))) {
    throw unavailable();
  }
  return {
    id: row.id,
    // New names are80 characters. Keep a bounded display of longer legacy labels.
    name: row.name?.slice(0, 1024) ?? null,
    createdAt: row.createdAt?.toISOString() ?? null,
  };
}

/** Read only this unlocked account's safe projection, not complete native rows. */
export async function readSavedPasskeys(request: Request, after: string | null): Promise<PasskeyPage> {
  try {
    request.signal.throwIfAborted();
    if (after !== null && !isPasskeyId(after)) throw new PasskeyManagementError('INVALID_REQUEST', 400);
    const expected = expectedViewer(request.headers);
    // Native resolution/expiry cleanup must happen before caller transaction locks.
    const binding = await resolveCurrentSession(new Headers(request.headers));
    requireViewer(binding, expected);
    return await getDatabase().transaction(async transaction => {
      const [account] = await transaction.select({ id: user.id }).from(user)
        .where(eq(user.id, binding.userId)).for('share');
      if (!account) throw new PasskeyManagementError('SESSION_REQUIRED', 401);
      const timingPolicy = await selectAccountSessionPolicy(transaction, binding.userId);
      await recheckSavedPasskeyListAccess(transaction, binding, timingPolicy);
      request.signal.throwIfAborted();
      const rows = await transaction.select({ id: passkey.id, name: passkey.name, createdAt: passkey.createdAt })
        .from(passkey).where(and(eq(passkey.userId, binding.userId), after === null ? undefined : gt(passkey.id, after)))
        .orderBy(asc(passkey.id)).limit(passkeyPageSize + 1);
      // The user lock stabilizes role timing. Recheck session, factor and
      // deadlines after the list read before publishing rows.
      await recheckSavedPasskeyListAccess(transaction, binding, timingPolicy);
      request.signal.throwIfAborted();
      const page = rows.slice(0, passkeyPageSize).map(displayPasskey);
      return { viewer: expected, passkeys: page,
        nextCursor: rows.length > passkeyPageSize ? page.at(-1)!.id : null };
    }, { isolationLevel: 'read committed' });
  } catch (error) { throw safeFailure(error); }
}

function retryAfter(value: string | null): number | undefined {
  if (value === null || !/^\d{1,4}$/.test(value)) return undefined;
  const seconds = Number(value);
  return seconds >= 1 && seconds <= 3600 ? seconds : undefined;
}

/** Read a bounded native response without forwarding any credential fields. */
async function nativeBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw unavailable();
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const consume = async () => {
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 16_384) throw unavailable();
        chunks.push(part.value);
      }
      signal.throwIfAborted();
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    };
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => { void reader.cancel().catch(() => {}); reject(unavailable()); };
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, 5_000);
    });
    signal.throwIfAborted();
    return await Promise.race([consume(), interrupted]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function mutateSavedPasskey(
  request: Request, id: string, operation: 'rename' | 'remove', name?: string,
): Promise<PasskeyMutationReceipt> {
  try {
    request.signal.throwIfAborted();
    if (!isPasskeyId(id) || (operation === 'rename'
      && (typeof name !== 'string' || name !== name.trim() || name.length < 1 || name.length > maximumPasskeyNameLength
        || /\p{Cc}/u.test(name)))) {
      throw new PasskeyManagementError('INVALID_REQUEST', 400);
    }
    const viewer = expectedViewer(request.headers);
    const nativePath = operation === 'rename' ? '/api/auth/passkey/update-passkey' : '/api/auth/passkey/delete-passkey';
    const headers = new Headers(request.headers);
    // These headers describe the caller's body, not our fixed native payload.
    for (const header of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(header);
    headers.delete(passkeyRemovalSignalHeader);
    headers.set('content-type', 'application/json');
    const nativeRequest = new Request(new URL(nativePath, request.url), {
      method: 'POST', headers, signal: request.signal,
      body: JSON.stringify(operation === 'rename' ? { id, name } : { id }),
    });
    // Use the maintained HTTP handler so its database-backed quotas still run.
    // Its wrapped native operation owns the user/session/key locks and freshness;
    // no outer transaction or default-connection resolver holds those locks here.
    const runNativeMutation = () => getAuthentication().handler(nativeRequest);
    const { response, credentialSignal } = operation === 'remove'
      && request.headers.get(passkeyRemovalSignalHeader) === passkeyRemovalSignalRequest
      ? await capturePasskeyRemovalSignal(id, new URL(request.url).hostname, runNativeMutation)
      : { response: await runNativeMutation(), credentialSignal: undefined };
    if (response.status === 429 || response.status >= 500) {
      void response.body?.cancel().catch(() => {});
      throw response.status === 429 ? classify(429, undefined,
        retryAfter(response.headers.get('retry-after') ?? response.headers.get('x-retry-after'))) : unavailable();
    }
    const result = await nativeBody(response, request.signal);
    if (!response.ok) throw classify(response.status, record(result) ? result.code : undefined);
    if (response.status !== 200 || !record(result)
      || (operation === 'remove' ? result.status !== true
        : !record(result.passkey) || result.passkey.id !== id || result.passkey.name !== name)) throw unavailable();
    request.signal.throwIfAborted();
    // Removing the key used for this sign-in intentionally invalidates subsequent
    // resource access. Do not undo that committed removal with a fresh proof read.
    return { viewer, passkeyId: id, operation, confirmed: true, ...(credentialSignal ? { credentialSignal } : {}) };
  } catch (error) { throw safeFailure(error); }
}

export const renameSavedPasskey = (request: Request, id: string, name: string) => mutateSavedPasskey(request, id, 'rename', name);
export const removeSavedPasskey = (request: Request, id: string) => mutateSavedPasskey(request, id, 'remove');
