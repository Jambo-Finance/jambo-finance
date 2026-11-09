// Test-only client transport. No product route imports or database connections.
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { TextDecoder } from 'node:util';

const { Headers, Response } = globalThis;
const maximumBytes = 204_800;
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin' };
const respond = (value, status = 200) => Response.json(value, { status, headers });
const failure = status => respond({ code: status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN'
  : status === 409 ? 'CONFLICT' : status >= 500 ? 'UNAVAILABLE' : 'INVALID_REQUEST' }, status);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const messageDto = message => ({ id: message.id, number: message.number, authorUserId: message.authorUserId,
  body: message.body, createdAt: message.createdAt });

async function readBoundedBody(request) {
  if (!request.body) throw new Error('INVALID_REQUEST');
  const reader = request.body.getReader();
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { void reader.cancel().catch(() => {}); reject(new Error('INVALID_REQUEST')); }, 5_000);
    });
    const consume = async () => {
      const chunks = []; let total = 0;
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maximumBytes) { void reader.cancel().catch(() => {}); throw new Error('INVALID_REQUEST'); }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(total); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    };
    return await Promise.race([consume(), deadline]);
  } finally { clearTimeout(timer); reader.releaseLock(); }
}

export function createClientConversationRequestHandler({ origin, runtime, policy }) {
  const location = new URL(origin);
  if (origin !== location.origin || location.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(location.hostname)
    || !location.port || !runtime || ['resolveCurrentSession', 'readTaxFilingCaseConversation', 'replyAsClient']
      .some(name => typeof runtime[name] !== 'function') || typeof policy?.recheckResourceAccess !== 'function') {
    throw new Error('EXPLICIT_CLIENT_TEST_RUNTIME_REQUIRED');
  }
  const resourcePolicy = Object.freeze({ recheckResourceAccess: policy.recheckResourceAccess });
  return async request => {
    const url = new URL(request.url);
    if (url.origin !== origin || url.pathname !== '/api/client-workspace' || url.search
      || request.headers.get('host') !== location.host || request.headers.get('origin') !== origin
      || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) return failure(403);
    if (request.method !== 'POST') return failure(405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure(415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure(413);
    let payload;
    try { payload = await readBoundedBody(request); } catch { return failure(400); }
    if (!object(payload) || Object.keys(payload).some(key => !['operation', 'input'].includes(key))
      || !['read', 'reply'].includes(payload.operation) || !object(payload.input)) return failure(400);
    const allowed = payload.operation === 'read' ? ['taxFilingCaseId', 'after', 'limit']
      : ['taxFilingCaseId', 'membershipRevision', 'clientRequestId', 'body'];
    if (Object.keys(payload.input).some(key => !allowed.includes(key)) || !Object.hasOwn(payload.input, 'taxFilingCaseId')
      || (payload.operation === 'reply' && allowed.some(key => !Object.hasOwn(payload.input, key)))) return failure(400);
    const input = Object.fromEntries(allowed.filter(key => Object.hasOwn(payload.input, key)).map(key => [key, payload.input[key]]));
    try {
      request.signal.throwIfAborted();
      const copiedHeaders = new Headers(request.headers);
      if (payload.operation === 'reply') return respond(messageDto(await runtime.replyAsClient(copiedHeaders, input, resourcePolicy)));
      const binding = await runtime.resolveCurrentSession(copiedHeaders);
      const snapshot = await runtime.readTaxFilingCaseConversation(copiedHeaders, input, resourcePolicy);
      if (snapshot.access.kind !== 'client') return failure(403);
      // Keep the client snapshot free of internal roster/picker projections even
      // if an unrelated staff DTO later gains more fields.
      const workspace = { taxFilingCase: snapshot.taxFilingCase, access: { kind: 'client', membershipRevision: snapshot.access.membershipRevision },
        permissions: { manageSupport: false, staffReply: null, clientReply: snapshot.permissions.clientReply
          ? { membershipRevision: snapshot.permissions.clientReply.membershipRevision } : null },
        messages: snapshot.messages.map(messageDto), nextAfter: snapshot.nextAfter };
      return respond({ viewerUserId: binding.userId, workspace });
    } catch (error) { return failure([400, 401, 403, 409, 429].includes(error?.statusCode) ? error.statusCode : 500); }
  };
}
