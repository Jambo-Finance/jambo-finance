import { normalizeCaseEmailAddress, normalizeCaseMessageId } from '@jambo-finance/case-mailbox/inspection';
import { taxFilingCaseReplyAddress } from '@jambo-finance/mail/contracts';

export type ZeptoMailReferenceSettings = Readonly<{
  clientId: string; clientSecret: string; refreshToken: string; mailAgentKey: string | null;
}>;
export type ZeptoMailReferenceDelivery = Readonly<{
  deliveryId: string; providerMessageId: string; recipientEmail: string;
  createdAt: Date; acceptedAt: Date; databaseNow: Date; expiresAt: Date;
}>;
export type ZeptoMailProviderReference = Readonly<{
  kind: 'zeptomail-api-rfc'; deliveryId: string; providerMessageId: string;
  recipientEmail: string; createdAt: Date; acceptedAt: Date; expiresAt: Date;
  messageId: string; emailReference: string; mailAgentKey: string; fromAddress: string;
  processedAt: Date; deliveredAt: Date; replyToVerified: boolean;
}>;
export type ZeptoMailReferenceFailure = 'CONFIGURATION' | 'INPUT' | 'EXPIRED' | 'ABORTED'
  | 'TIMEOUT' | 'AUTHENTICATION' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'NOT_READY'
  | 'AMBIGUOUS' | 'MISMATCH' | 'RESPONSE';
export class ZeptoMailReferenceError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(readonly reason: ZeptoMailReferenceFailure, readonly retryAfterMs?: number) {
    super(`ZEPTOMAIL_REFERENCE_${reason}`);
    this.name = 'ZeptoMailReferenceError'; this.code = this.message;
    this.retryable = ['TIMEOUT', 'RATE_LIMITED', 'UNAVAILABLE', 'NOT_READY'].includes(reason);
  }
}
const credentials = /^[A-Za-z0-9._-]{1,4096}$/;
// This is the full three-part Agent marker verified for this account, not its UI ID.
const agent = /^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){2}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maximumBytes = 65536, clockTolerance = 300_000;
function fail(reason: ZeptoMailReferenceFailure, retryAfterMs?: number): never {
  throw new ZeptoMailReferenceError(reason, retryAfterMs);
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const validDate = (value: unknown): value is Date => value instanceof Date && Number.isFinite(value.getTime());

/** Pure preparation check. No environment/files are loaded by this function. */
export function readZeptoMailReferenceSettings(environment: NodeJS.ProcessEnv): ZeptoMailReferenceSettings | null {
  if (!environment || typeof environment !== 'object') fail('CONFIGURATION');
  const values = ['ZEPTOMAIL_REFERENCE_CLIENT_ID', 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET',
    'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN'].map(key => environment[key]);
  const mailAgentKey = environment.ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY;
  if (mailAgentKey !== undefined && (mailAgentKey.length > 256 || !agent.test(mailAgentKey))) fail('CONFIGURATION');
  if (values.every(value => value === undefined)) return null;
  if (values.some(value => typeof value !== 'string' || !credentials.test(value))) fail('CONFIGURATION');
  return Object.freeze({ clientId: values[0]!, clientSecret: values[1]!, refreshToken: values[2]!,
    mailAgentKey: mailAgentKey ?? null });
}

function aborted(signal: AbortSignal): never {
  fail(signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED');
}
function check(signal: AbortSignal) { if (signal.aborted) aborted(signal); }
function wait<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  check(signal);
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      cleanup();
      try { aborted(signal); } catch (error) { reject(error); }
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}
function actualMessageId(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 254) return null;
  return normalizeCaseMessageId(value.startsWith('<') ? value : `<${value}>`);
}
function timestamp(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length > 80
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const result = new Date(value);
  return validDate(result) ? result : null;
}

/** Fixed-origin read-only capability. Its values and provider bodies never enter errors. */
export function createZeptoMailReferenceReader(settings: ZeptoMailReferenceSettings & Readonly<{
  mailAgentKey: string; fromAddress: string;
}>, dependencies: Readonly<{ fetch?: typeof globalThis.fetch; now?: () => Date }> = {}) {
  if (!settings || [settings.clientId, settings.clientSecret, settings.refreshToken]
    .some(value => typeof value !== 'string' || !credentials.test(value))
    || typeof settings.mailAgentKey !== 'string' || settings.mailAgentKey.length > 256 || !agent.test(settings.mailAgentKey)
    || typeof settings.fromAddress !== 'string'
    || normalizeCaseEmailAddress(settings.fromAddress) !== settings.fromAddress) fail('CONFIGURATION');
  const { clientId, clientSecret, refreshToken, mailAgentKey, fromAddress } = settings;
  const fetcher = dependencies.fetch ?? globalThis.fetch, now = dependencies.now ?? (() => new Date());
  if (typeof fetcher !== 'function' || typeof now !== 'function') fail('CONFIGURATION');
  const time = () => { const value = now(); if (!validDate(value)) fail('CONFIGURATION'); return value.getTime(); };
  function retryAfter(value: string | null): number {
    const header = value?.trim();
    if (!header) return 30_000;
    let milliseconds: number;
    if (/^\d+$/.test(header)) milliseconds = Number(header) * 1000;
    else {
      // Native Date parsing supports the standard HTTP-date and its obsolete
      // weekday forms; numeric/fractional values are not date substitutes.
      if (!/^[A-Za-z]{3,9}(?:,| )[ \t]?/.test(header)) return 30_000;
      const at = Date.parse(header);
      if (!Number.isFinite(at)) return 30_000;
      milliseconds = at - time();
    }
    // Never cap a provider deadline to an earlier retry. Oversized deadlines
    // need operator review rather than a request sent before Zoho permits it.
    if (!Number.isFinite(milliseconds) || milliseconds > 86_400_000) fail('RESPONSE');
    return Math.max(1000, milliseconds);
  }
  type Token = Readonly<{ value: string; validUntil: number }>;
  type Flight = { promise: Promise<Token>; controller: AbortController; waiters: number; settled: boolean };
  let cache: Token | null = null, flight: Flight | null = null;

  async function json(url: string, init: RequestInit, supplied: AbortSignal): Promise<Record<string, unknown>> {
    const signal = AbortSignal.any([supplied, AbortSignal.timeout(20_000)]);
    check(signal);
    let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const pending = Promise.resolve().then(() => { check(signal);
        return fetcher(url, { ...init, signal, redirect: 'error', cache: 'no-store' }); });
      void pending.then(value => { if (signal.aborted) void value.body?.cancel().catch(() => {}); }, () => {});
      response = await wait(pending, signal);
      if (response.status !== 200) {
        if (response.status === 401 || response.status === 403) fail('AUTHENTICATION');
        if (response.status === 404) fail('NOT_READY', 30_000);
        if (response.status === 429) {
          fail('RATE_LIMITED', retryAfter(response.headers.get('retry-after')));
        }
        if (response.status >= 500) fail('UNAVAILABLE', 30_000);
        fail('RESPONSE');
      }
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) fail('RESPONSE');
      if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) fail('RESPONSE');
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let bytes = 0;
      for (;;) {
        const part = await wait(reader.read(), signal); check(signal);
        if (part.done) break;
        if (!(part.value instanceof Uint8Array) || (bytes += part.value.byteLength) > maximumBytes) fail('RESPONSE');
        chunks.push(Uint8Array.from(part.value));
      }
      const joined = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined)); }
      catch { fail('RESPONSE'); }
      if (!object(value)) fail('RESPONSE');
      return value;
    } catch (error) {
      if (signal.aborted) aborted(signal);
      if (error instanceof ZeptoMailReferenceError) throw error;
      return fail('UNAVAILABLE', 30_000);
    } finally {
      if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      else if (response?.body) void response.body.cancel().catch(() => {});
    }
  }

  async function refresh(signal: AbortSignal): Promise<Token> {
    const value = await json('https://accounts.zoho.com/oauth/v2/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
    }, signal);
    if ('error' in value || typeof value.access_token !== 'string' || !credentials.test(value.access_token)
      || value.scope !== undefined && value.scope !== 'Zeptomail.email.READ'
      || !Number.isSafeInteger(value.expires_in) || Number(value.expires_in) < 1 || Number(value.expires_in) > 86400) fail('AUTHENTICATION');
    const lifetime = Number(value.expires_in) * 1000;
    return Object.freeze({ value: value.access_token,
      validUntil: time() + lifetime - Math.min(60_000, Math.floor(lifetime / 2)) });
  }
  async function access(signal: AbortSignal): Promise<string> {
    check(signal);
    if (cache && cache.validUntil > time()) return cache.value;
    if (!flight) {
      const controller = new AbortController();
      const current: Flight = { controller, waiters: 0, settled: false, promise: Promise.resolve(null as never) };
      current.promise = refresh(controller.signal).then(value => {
        if (controller.signal.aborted) aborted(controller.signal);
        cache = value; return value;
      }).finally(() => { current.settled = true; if (flight === current) flight = null; });
      flight = current;
    }
    const current = flight; current.waiters++;
    try { return (await wait(current.promise, signal)).value; }
    finally {
      current.waiters--;
      if (!current.waiters && !current.settled) {
        if (flight === current) flight = null;
        current.controller.abort();
      }
    }
  }
  function delivery(input: ZeptoMailReferenceDelivery) {
    if (!input || !uuid.test(input.deliveryId) || typeof input.providerMessageId !== 'string'
      || !/^zeptomail:[A-Za-z0-9._:-]{1,502}$/.test(input.providerMessageId)
      || normalizeCaseEmailAddress(input.recipientEmail) !== input.recipientEmail
      || ![input.createdAt, input.acceptedAt, input.databaseNow, input.expiresAt].every(validDate)) fail('INPUT');
    const value = { deliveryId: input.deliveryId, providerMessageId: input.providerMessageId,
      recipientEmail: input.recipientEmail, createdAt: new Date(input.createdAt), acceptedAt: new Date(input.acceptedAt),
      databaseNow: new Date(input.databaseNow), expiresAt: new Date(input.expiresAt) };
    if (value.createdAt > value.acceptedAt || value.acceptedAt > value.databaseNow || value.expiresAt <= value.acceptedAt) fail('INPUT');
    if (value.expiresAt <= value.databaseNow) fail('EXPIRED');
    return Object.freeze(value);
  }
  function normalized(raw: unknown, current: ReturnType<typeof delivery>) {
    if (!object(raw) || !object(raw.email_info) || raw.request_id !== current.providerMessageId.slice(10)) fail('MISMATCH');
    const info = raw.email_info;
    const messageId = actualMessageId(info.message_id), emailId = actualMessageId(info.email_reference);
    if (!messageId || messageId !== emailId || typeof info.email_reference !== 'string'
      || info.mailagent_key !== mailAgentKey || !object(info.from)
      || normalizeCaseEmailAddress(info.from.address) !== fromAddress
      || !Array.isArray(info.to) || info.to.length !== 1 || !object(info.to[0])
      || normalizeCaseEmailAddress(info.to[0].address) !== current.recipientEmail) fail('MISMATCH');
    for (const extra of ['cc', 'bcc']) if (info[extra] !== undefined
      && (!Array.isArray(info[extra]) || info[extra].length)) fail('MISMATCH');
    for (const source of [raw, info]) if ('client_reference' in source
      && source.client_reference !== current.deliveryId) fail('MISMATCH');
    let replyToVerified = false;
    if ('reply_to' in info) {
      if (!Array.isArray(info.reply_to) || info.reply_to.length !== 1 || !object(info.reply_to[0])
        || normalizeCaseEmailAddress(info.reply_to[0].address) !== taxFilingCaseReplyAddress) fail('MISMATCH');
      replyToVerified = true;
    }
    const processedAt = timestamp(info.processed_time);
    if (!processedAt || processedAt.getTime() < current.createdAt.getTime() - clockTolerance
      || processedAt.getTime() > current.acceptedAt.getTime() + clockTolerance) fail('MISMATCH');
    return { messageId, emailReference: info.email_reference, processedAt, replyToVerified };
  }
  function delivered(raw: unknown, current: ReturnType<typeof delivery>, processedAt: Date): Date {
    if (!object(raw) || !object(raw.email_delivery_details)) fail('NOT_READY', 30_000);
    const details = raw.email_delivery_details; const matches: Date[] = []; let count = 0;
    for (const [field, timeField] of [['delivery', 'delivery_time'], ['delivered', 'time']]) {
      const entries = details[field];
      if (entries === undefined) continue;
      if (!Array.isArray(entries) || (count += entries.length) > 8) fail('RESPONSE');
      for (const entry of entries) {
        if (!object(entry) || normalizeCaseEmailAddress(entry.recipient) !== current.recipientEmail) fail('MISMATCH');
        const at = timestamp(entry[timeField]);
        if (!at || at.getTime() < processedAt.getTime() - clockTolerance
          || at.getTime() > current.databaseNow.getTime() + clockTolerance) fail('MISMATCH');
        matches.push(at);
      }
    }
    if (!matches.length) fail('NOT_READY', 30_000);
    // Conflicting delivery timestamps cannot silently become one trusted event.
    if (matches.some(value => value.getTime() !== matches[0].getTime())) fail('AMBIGUOUS');
    return new Date(matches[0]);
  }
  return Object.freeze({
    async read(input: ZeptoMailReferenceDelivery, signal?: AbortSignal): Promise<ZeptoMailProviderReference> {
      const operation = signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
      let bearer: string | undefined;
      try {
        check(operation); const current = delivery(input); bearer = await access(operation);
        const headers = { Authorization: `Zoho-oauthtoken ${bearer}`, accept: 'application/json' };
        const query = new URLSearchParams({ request_id: current.providerMessageId.slice(10),
          client_reference: current.deliveryId, mailagent_key: mailAgentKey,
          to: current.recipientEmail, limit: '3', offset: '0' });
        const listed = await json(`https://zeptomail.zoho.com/v1.1/email?${query}`, { method: 'GET', headers }, operation);
        if (listed.status !== 'success' || !object(listed.data) || !Array.isArray(listed.data.logs)) fail('RESPONSE');
        const logs = listed.data.logs;
        if (!logs.length) fail('NOT_READY', 30_000);
        if (logs.length !== 1) fail('AMBIGUOUS');
        const row = normalized(logs[0], current);
        const detailed = await json(`https://zeptomail.zoho.com/v1.1/email/email-reference/${encodeURIComponent(row.emailReference)}`,
          { method: 'GET', headers }, operation);
        if (detailed.status !== 'success') fail('RESPONSE');
        const detail = normalized(detailed.data, current);
        if (row.emailReference !== detail.emailReference || row.messageId !== detail.messageId
          || row.processedAt.getTime() !== detail.processedAt.getTime()) fail('MISMATCH');
        const deliveredAt = delivered(detailed.data, current, detail.processedAt);
        return Object.freeze({ kind: 'zeptomail-api-rfc', deliveryId: current.deliveryId,
          providerMessageId: current.providerMessageId, recipientEmail: current.recipientEmail,
          createdAt: new Date(current.createdAt), acceptedAt: new Date(current.acceptedAt), expiresAt: new Date(current.expiresAt),
          messageId: detail.messageId, emailReference: detail.emailReference, mailAgentKey, fromAddress,
          processedAt: new Date(detail.processedAt), deliveredAt, replyToVerified: row.replyToVerified && detail.replyToVerified });
      } catch (error) {
        if (operation.aborted) aborted(operation);
        if (error instanceof ZeptoMailReferenceError) {
          if (error.reason === 'AUTHENTICATION' && cache?.value === bearer) cache = null;
          throw error;
        }
        fail('UNAVAILABLE', 30_000);
      }
    },
  });
}
