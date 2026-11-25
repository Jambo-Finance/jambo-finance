import 'server-only';

import {
  isPasskeyId, maximumPasskeyNameLength,
  type PasskeyMutationReceipt, type PasskeyPage,
} from '../../features/authentication/passkey-management-contract';
import { traceAuthRequest } from './database-trace';
import { privateJson, isSameOriginRequest } from './session-policy-handler';
import { PasskeyManagementError, readSavedPasskeys, renameSavedPasskey, removeSavedPasskey } from './passkey-management';

const maximumBodyBytes = 2048;
const collectionPath = '/api/account/passkeys';
const itemPath = /^\/api\/account\/passkeys\/([A-Za-z0-9_-]{1,512})$/;
const errorStatuses = {
  SESSION_REQUIRED: 401, SESSION_CHANGED: 409, FRESH_SIGN_IN_REQUIRED: 401, FORBIDDEN: 403,
  PASSKEY_NOT_FOUND: 404, INVALID_REQUEST: 400, PASSKEY_MANAGEMENT_UNAVAILABLE: 503, RATE_LIMITED: 429,
} as const;
const failure = (code: keyof typeof errorStatuses, status: number = errorStatuses[code]) => privateJson({ code }, status);

export type PasskeyManagementServices = Readonly<{
  list(request: Request, after: string | null): Promise<PasskeyPage>;
  rename(request: Request, passkeyId: string, name: string): Promise<PasskeyMutationReceipt>;
  remove(request: Request, passkeyId: string): Promise<PasskeyMutationReceipt>;
}>;

async function readBodyBytes(request: Request, maximumBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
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
      return bytes;
    };
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => { void reader.cancel().catch(() => {}); reject(new Error('INVALID_BODY')); };
      request.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, 5_000);
    });
    request.signal.throwIfAborted();
    return await Promise.race([consume(), interrupted]);
  } finally {
    clearTimeout(timer);
    if (abort) request.signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function renameInput(request: Request): Promise<string> {
  const bytes = await readBodyBytes(request, maximumBodyBytes);
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== 1 || !('name' in value) || typeof value.name !== 'string') throw new Error('INVALID_BODY');
  const name = value.name.trim();
  if (name.length < 1 || name.length > maximumPasskeyNameLength || /\p{Cc}/u.test(name)) throw new Error('INVALID_BODY');
  return name;
}

/** Bounded resource transport; caller services own current identity and policy. */
export function createPasskeyManagementRequestHandler(options: { origin: string; services: PasskeyManagementServices }) {
  const location = new URL(options.origin);
  if (location.origin !== options.origin || !['https:', 'http:'].includes(location.protocol)
    || Object.keys(options.services).length !== 3
    || Object.values(options.services).some(service => typeof service !== 'function')
    || !['list', 'rename', 'remove'].every(name => Object.hasOwn(options.services, name))) {
    throw new Error('An exact origin and passkey services are required.');
  }
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!isSameOriginRequest(request, location)) return failure('FORBIDDEN');
    if (url.hash) return failure('INVALID_REQUEST');
    const item = itemPath.exec(url.pathname);
    const collection = url.pathname === collectionPath;
    if (!collection && !item) return failure('INVALID_REQUEST', 404);
    if (collection ? request.method !== 'GET' : !['PATCH', 'DELETE'].includes(request.method)) return failure('INVALID_REQUEST', 405);
    let after: string | null = null;
    if (collection) {
      if ([...url.searchParams.keys()].some(name => name !== 'after') || url.searchParams.getAll('after').length > 1) return failure('INVALID_REQUEST');
      after = url.searchParams.get('after');
      if (after !== null && !isPasskeyId(after)) return failure('INVALID_REQUEST');
    } else if (url.search) return failure('INVALID_REQUEST');
    let name: string | undefined;
    if (request.method === 'PATCH') {
      if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
        || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
      const length = request.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure('INVALID_REQUEST', 413);
      try { name = await renameInput(request); } catch { return failure('INVALID_REQUEST'); }
    } else {
      const length = request.headers.get('content-length');
      if (length !== null && length !== '0') return failure('INVALID_REQUEST');
      // Next can provide a stream for a bodyless browser DELETE. Only actual
      // bytes are forbidden; EOF must still arrive within the bounded deadline.
      if (request.body !== null) {
        try { await readBodyBytes(request, 0); } catch { return failure('INVALID_REQUEST'); }
      }
    }
    try {
      request.signal.throwIfAborted();
      const result = collection ? await options.services.list(request, after)
        : request.method === 'PATCH' ? await options.services.rename(request, item![1], name!)
          : await options.services.remove(request, item![1]);
      request.signal.throwIfAborted();
      return privateJson(result);
    } catch (error) {
      if (error instanceof PasskeyManagementError && Object.hasOwn(errorStatuses, error.code)
        && error.statusCode === errorStatuses[error.code]) {
        const response = failure(error.code);
        if (error.code === 'RATE_LIMITED' && Number.isInteger(error.retryAfterSeconds)
          && error.retryAfterSeconds! >= 1 && error.retryAfterSeconds! <= 3600) {
          response.headers.set('Retry-After', String(error.retryAfterSeconds));
        }
        return response;
      }
      return failure('PASSKEY_MANAGEMENT_UNAVAILABLE');
    }
  };
}

export function handlePasskeyManagementRequest(request: Request, options: { origin: string }): Promise<Response> {
  const handle = createPasskeyManagementRequestHandler({ origin: options.origin,
    services: { list: readSavedPasskeys, rename: renameSavedPasskey, remove: removeSavedPasskey } });
  if (request.method === 'GET') return traceAuthRequest('passkey_list', () => handle(request));
  if (request.method === 'PATCH') return traceAuthRequest('passkey_rename', () => handle(request));
  if (request.method === 'DELETE') return traceAuthRequest('passkey_remove', () => handle(request));
  return handle(request);
}
