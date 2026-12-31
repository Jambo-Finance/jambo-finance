import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalEmail, requireUuid } from './config.js';

type ZeptoMailFeedbackEvent = Readonly<
  {
    providerRequestId: string;
  } & (
    | {
        kind: 'hard-bounce' | 'soft-bounce';
        clientReference: string | null;
        recipient: string;
      }
    | {
        kind: 'complaint-review';
        clientReference: null;
        recipient: null;
      }
  )
>;

export type ZeptoMailFeedbackBatch = Readonly<{
  agentKey: string;
  webhookRequestId: string;
  payloadSha256: string;
  events: readonly ZeptoMailFeedbackEvent[];
}>;

const maximumBodyBytes = 64 * 1024;
const maximumClockSkewMs = 5 * 60 * 1000;
const providerId = /^[A-Za-z0-9._:-]{1,512}$/;
const mailbox = /^[^@\s,;<>\p{Cc}]+@[^@\s,;<>\p{Cc}]+\.[^@\s,;<>\p{Cc}]+$/u;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function readBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<Buffer | 400 | 413> {
  if (!body || body.locked) return 400;
  const reader = body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maximumBodyBytes) return 413;
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, bytes);
  } catch {
    return 400;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function decodePayload(
  body: Buffer,
  mediaType: 'application/x-www-form-urlencoded' | 'application/json',
): string | 400 {
  try {
    const text = utf8.decode(body);
    if (mediaType === 'application/json') return text;
    const separator = text.indexOf('=');
    if (
      separator < 1 ||
      text.includes('&') ||
      !/^[A-Za-z0-9_.-]{1,64}$/.test(text.slice(0, separator))
    )
      return 400;
    return decodeURIComponent(text.slice(separator + 1).replace(/\+/g, ' '));
  } catch {
    return 400;
  }
}

function readSignature(header: string | null, now: number): Buffer | null {
  if (!header || header.length > 256) return null;
  const fields = new Map<string, string>();
  for (const part of header.split(';')) {
    const field = /^\s*(ts|s|s-algorithm)=([^\s;]+)\s*$/.exec(part);
    if (!field || fields.has(field[1])) return null;
    fields.set(field[1], field[2]);
  }
  const timestamp = fields.get('ts') ?? '';
  const encoded = fields.get('s');
  if (
    !/^\d{13}$/.test(timestamp) ||
    !Number.isFinite(now) ||
    Math.abs(now - Number(timestamp)) > maximumClockSkewMs ||
    !encoded ||
    fields.get('s-algorithm') !== 'HmacSHA256'
  )
    return null;
  try {
    const base64 = decodeURIComponent(encoded);
    if (!/^[A-Za-z0-9+/]{43}=$/.test(base64)) return null;
    const bytes = Buffer.from(base64, 'base64');
    return bytes.toString('base64') === base64 ? bytes : null;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function deliveryReference(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return requireUuid(value);
  } catch {
    return null;
  }
}

function parseFeedback(
  payload: string,
  agentKey: string,
): ZeptoMailFeedbackBatch | 400 | 401 {
  let envelope: Record<string, unknown>;
  try {
    envelope = record(JSON.parse(payload));
  } catch {
    return 400;
  }
  const { mailagent_key, webhook_request_id, event_name, event_message } =
    envelope;
  if (typeof mailagent_key !== 'string' || !providerId.test(mailagent_key))
    return 400;
  if (mailagent_key !== agentKey) return 401;
  if (
    typeof webhook_request_id !== 'string' ||
    !providerId.test(webhook_request_id) ||
    !Array.isArray(event_name) ||
    event_name.length !== 1 ||
    typeof event_name[0] !== 'string' ||
    !event_name[0] ||
    !Array.isArray(event_message) ||
    !event_message.length
  )
    return 400;

  const bounceType =
    event_name[0] === 'hardbounce'
      ? 'hard-bounce'
      : event_name[0] === 'softbounce'
        ? 'soft-bounce'
        : null;
  // This is the complaint envelope exercised locally. Unknown event names need review.
  if (!bounceType && event_name[0] !== 'fbl_complaint') return 400;
  const events: ZeptoMailFeedbackEvent[] = [];
  for (const item of event_message) {
    const { request_id, email_info, event_data } = record(item);
    if (
      typeof request_id !== 'string' ||
      !providerId.test(request_id) ||
      !Array.isArray(event_data) ||
      !event_data.length
    )
      return 400;
    const info = record(email_info);
    for (const entry of event_data) {
      const { object, details } = record(entry);
      if (!bounceType) {
        if (object !== 'fbl_complaint' || info.object !== 'fbl_complaint')
          return 400;
        events.push({
          kind: 'complaint-review',
          providerRequestId: request_id,
          clientReference: null,
          recipient: null,
        });
        continue;
      }
      if (
        object !== event_name[0] ||
        !Array.isArray(details) ||
        !details.length ||
        !Array.isArray(info.to)
      )
        return 400;
      const addressed = new Set(
        info.to.map((target) => record(record(target).email_address).address),
      );
      for (const detail of details) {
        const recipient = record(detail).bounced_recipient;
        if (
          typeof recipient !== 'string' ||
          !mailbox.test(recipient) ||
          !addressed.has(recipient)
        )
          return 400;
        try {
          canonicalEmail(recipient);
        } catch {
          return 400;
        }
        events.push({
          kind: bounceType,
          providerRequestId: request_id,
          clientReference: deliveryReference(info.client_reference),
          recipient,
        });
      }
    }
  }
  return {
    agentKey,
    webhookRequestId: webhook_request_id,
    payloadSha256: createHash('sha256').update(payload, 'utf8').digest('hex'),
    events,
  };
}

function reply(status: number): Response {
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  if (status === 405) headers.set('Allow', 'POST');
  return new Response(null, { status, headers });
}

/** The recorder must commit the batch idempotently before resolving. */
export function createZeptoMailFeedbackHandler(
  {
    agentKey,
    signingSecret,
  }: Readonly<{ agentKey: string; signingSecret: string }>,
  recordFeedback: (batch: ZeptoMailFeedbackBatch) => Promise<void>,
  clock = Date.now,
): (request: Request) => Promise<Response> {
  if (
    typeof agentKey !== 'string' ||
    !providerId.test(agentKey) ||
    typeof signingSecret !== 'string' ||
    !signingSecret
  ) {
    throw new Error('ZeptoMail feedback requires an Agent and signing key.');
  }
  return async (request) => {
    if (request.method !== 'POST') return reply(405);
    const contentType = request.headers.get('content-type');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (
      !contentType ||
      contentType.includes(',') ||
      (mediaType !== 'application/x-www-form-urlencoded' &&
        mediaType !== 'application/json')
    )
      return reply(415);
    const signature = readSignature(
      request.headers.get('producer-signature'),
      clock(),
    );
    if (!signature) return reply(401);
    const body = await readBody(request.body);
    if (typeof body === 'number') return reply(body);
    const expected = createHmac('sha256', signingSecret).update(body).digest();
    if (!timingSafeEqual(signature, expected)) return reply(401);
    const payload = decodePayload(body, mediaType);
    if (typeof payload !== 'string') return reply(payload);
    const batch = parseFeedback(payload, agentKey);
    if (typeof batch === 'number') return reply(batch);
    try {
      await recordFeedback(batch);
    } catch {
      return reply(503);
    }
    return reply(200);
  };
}
