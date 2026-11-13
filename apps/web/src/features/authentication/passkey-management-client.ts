import { parseAuthenticationRetryAfter } from './authentication-client';
import { passkeyEnrollmentHeaders } from './passkey-enrollment-contract';
import { isPasskeyId, isWebAuthnCredentialId, maximumPasskeyNameLength, passkeyPageSize,
  passkeyRemovalSignalHeader, passkeyRemovalSignalRequest,
  type PasskeyManagementViewer, type PasskeyMutationReceipt, type PasskeyPage } from './passkey-management-contract';

export class PasskeyManagementError extends Error {
  constructor(public readonly code: string, public readonly statusCode: number,
    public readonly uncertain = false, public readonly retryAfterSeconds?: number) {
    super('The passkey request could not be confirmed.');
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
const text = (value: unknown, maximum = 512): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum;
const date = (value: unknown): value is string => typeof value === 'string' && value.length <= 40
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const sameViewer = (value: unknown, expected: PasskeyManagementViewer) => record(value)
  && exact(value, ['userId', 'sessionId']) && value.userId === expected.userId && value.sessionId === expected.sessionId;
const validViewer = (value: PasskeyManagementViewer) => text(value.userId) && text(value.sessionId);
const mutationReceiptFields = ['viewer', 'passkeyId', 'operation', 'confirmed'];

function passkeySignalBrowser() {
  if (typeof window === 'undefined' || !window.isSecureContext
    || typeof window.PublicKeyCredential?.signalUnknownCredential !== 'function') return;

  const navigator = window.navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = navigator.userAgentData?.platform || navigator.platform;
  const userAgent = navigator.userAgent;
  // Apple Passwords can remove another account's credential on the same RP.
  // Check both platform and user agent, including iPad's desktop-mode identity.
  if (/mac|iphone|ipad|ipod|visionos/i.test([platform, navigator.platform, userAgent].join(' '))
    || !/^(?:win(?:32|64|dows)?|linux\b.*|android|chrome\s?os)$/i.test(platform)) return;
  return window;
}

function readCredentialSignal(value: unknown) {
  if (record(value) && exact(value, ['rpId', 'credentialId'])
    && typeof value.rpId === 'string' && /^[a-z0-9.-]{1,253}$/.test(value.rpId)
    && isWebAuthnCredentialId(value.credentialId)) {
    return Object.freeze({ rpId: value.rpId, credentialId: value.credentialId });
  }
}

/** A strict display projection keeps native credential fields out of browser state. */
export function readPasskeyPage(value: unknown, expected: PasskeyManagementViewer): PasskeyPage {
  if (!validViewer(expected) || !record(value) || !exact(value, ['viewer', 'passkeys', 'nextCursor'])
    || !sameViewer(value.viewer, expected) || !Array.isArray(value.passkeys) || value.passkeys.length > passkeyPageSize
    || !value.passkeys.every(key => record(key) && exact(key, ['id', 'name', 'createdAt']) && isPasskeyId(key.id)
      && (key.name === null || typeof key.name === 'string' && key.name.length <= 1024)
      && (key.createdAt === null || date(key.createdAt)))
    || new Set(value.passkeys.map(key => key.id)).size !== value.passkeys.length
    || (value.nextCursor !== null && (!isPasskeyId(value.nextCursor) || value.passkeys.length !== passkeyPageSize
      || value.passkeys.at(-1)?.id !== value.nextCursor))) {
    throw new PasskeyManagementError('PASSKEY_MANAGEMENT_UNAVAILABLE', 502);
  }
  return Object.freeze({ viewer: Object.freeze({ ...expected }),
    passkeys: Object.freeze(value.passkeys.map(key => Object.freeze({ ...key }))), nextCursor: value.nextCursor }) as PasskeyPage;
}

export function readPasskeyMutationReceipt(value: unknown, expected: PasskeyManagementViewer,
  passkeyId: string, operation: 'rename' | 'remove'): PasskeyMutationReceipt {
  if (!validViewer(expected) || !record(value)
    || !exact(value, operation === 'remove' && Object.hasOwn(value, 'credentialSignal')
      ? [...mutationReceiptFields, 'credentialSignal'] : mutationReceiptFields)
    || !sameViewer(value.viewer, expected) || value.passkeyId !== passkeyId || value.operation !== operation || value.confirmed !== true) {
    throw new PasskeyManagementError('PASSKEY_OPERATION_UNCONFIRMED', 502, true);
  }
  const credentialSignal = operation === 'remove' ? readCredentialSignal(value.credentialSignal) : undefined;
  return Object.freeze({ viewer: Object.freeze({ ...expected }), passkeyId, operation, confirmed: true,
    ...(credentialSignal ? { credentialSignal } : {}) });
}

export type PasskeyManagementClient = {
  list(viewer: PasskeyManagementViewer, after?: string | null, signal?: AbortSignal): Promise<PasskeyPage>;
  rename(viewer: PasskeyManagementViewer, id: string, name: string, signal?: AbortSignal): Promise<PasskeyMutationReceipt>;
  remove(viewer: PasskeyManagementViewer, id: string, signal?: AbortSignal): Promise<PasskeyMutationReceipt>;
};

export function createPasskeyManagementClient(options: { fetch?: typeof globalThis.fetch } = {}): PasskeyManagementClient {
  const send = options.fetch ?? globalThis.fetch;
  const endpoint = '/api/account/passkeys';
  async function request(viewer: PasskeyManagementViewer, url: string, method: 'GET' | 'PATCH' | 'DELETE',
    signal?: AbortSignal, body?: { name: string }, requestCredentialSignal = false): Promise<unknown> {
    const mutation = method !== 'GET';
    if (!validViewer(viewer)) throw new PasskeyManagementError('SESSION_CHANGED', 401);
    const deadline = AbortSignal.timeout(15_000);
    const current = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      current.throwIfAborted();
      const response = await send(url, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: current,
        headers: { accept: 'application/json', [passkeyEnrollmentHeaders.userId]: viewer.userId,
          [passkeyEnrollmentHeaders.sessionId]: viewer.sessionId, ...(body ? { 'content-type': 'application/json' } : {}),
          ...(requestCredentialSignal ? { [passkeyRemovalSignalHeader]: passkeyRemovalSignalRequest } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
        throw new PasskeyManagementError(mutation ? 'PASSKEY_OPERATION_UNCONFIRMED' : 'PASSKEY_MANAGEMENT_UNAVAILABLE', 502, mutation);
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let length = 0;
      try {
        while (true) {
          current.throwIfAborted();
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 65_536) throw new PasskeyManagementError(mutation ? 'PASSKEY_OPERATION_UNCONFIRMED' : 'PASSKEY_MANAGEMENT_UNAVAILABLE', 502, mutation);
          chunks.push(chunk.value);
        }
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      current.throwIfAborted();
      if (!response.ok) {
        const code = record(value) && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.code)
          ? value.code : 'PASSKEY_MANAGEMENT_UNAVAILABLE';
        throw new PasskeyManagementError(code, response.status, mutation && response.status >= 500,
          parseAuthenticationRetryAfter(response.headers.get('retry-after')));
      }
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PasskeyManagementError) throw error;
      throw new PasskeyManagementError(mutation ? 'PASSKEY_OPERATION_UNCONFIRMED' : 'PASSKEY_MANAGEMENT_UNAVAILABLE', 503, mutation);
    }
  }
  return {
    async list(viewer, after, signal) {
      if (after !== undefined && after !== null && !isPasskeyId(after)) throw new PasskeyManagementError('INVALID_PASSKEY_REQUEST', 400);
      const value = await request(viewer, endpoint + (after ? '?after=' + encodeURIComponent(after) : ''), 'GET', signal);
      const page = readPasskeyPage(value, viewer);
      if (after && (page.passkeys.some(key => key.id === after) || page.nextCursor === after)) {
        throw new PasskeyManagementError('PASSKEY_MANAGEMENT_UNAVAILABLE', 502);
      }
      return page;
    },
    async rename(viewer, id, name, signal) {
      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!isPasskeyId(id) || !cleanName || cleanName.length > maximumPasskeyNameLength || /\p{Cc}/u.test(cleanName)) {
        throw new PasskeyManagementError('INVALID_PASSKEY_REQUEST', 400);
      }
      return readPasskeyMutationReceipt(await request(viewer, endpoint + '/' + encodeURIComponent(id), 'PATCH', signal, { name: cleanName }), viewer, id, 'rename');
    },
    async remove(viewer, id, signal) {
      if (!isPasskeyId(id)) throw new PasskeyManagementError('INVALID_PASSKEY_REQUEST', 400);
      const browser = passkeySignalBrowser();
      const response = await request(viewer, endpoint + '/' + encodeURIComponent(id), 'DELETE', signal, undefined, !!browser);
      const { credentialSignal, ...receipt } = readPasskeyMutationReceipt(response, viewer, id, 'remove');
      if (!signal?.aborted && browser && credentialSignal?.rpId === browser.location.hostname) {
        // The provider may ignore, reject or never settle the request.
        try { void browser.PublicKeyCredential.signalUnknownCredential(credentialSignal).catch(() => {}); }
        catch { /* The server already confirmed removal. */ }
      }
      return Object.freeze(receipt);
    },
  };
}
