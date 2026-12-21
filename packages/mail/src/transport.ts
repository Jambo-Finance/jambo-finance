import { Buffer } from 'node:buffer';
import { canonicalEmail, requireUuid } from './config.js';

export type EmailMessage = Readonly<{
  to: string;
  subject: string;
  text: string;
  html?: string;
  clientReference?: string;
  fromAddress?: string;
  omitReplyTo?: boolean;
  replyToAddress?: string;
  caseDeliveryId?: string;
}>;

export type ZeptoMailSettings = Readonly<{
  apiUrl: string;
  sendToken: string;
  fromAddress: string;
  replyToAddress?: string;
}>;

type ZeptoMailReceiptChecks = Readonly<{
  code: 'EM_101' | 'EM_104' | 'other' | null;
  validRequestId: boolean;
}>;

export class ZeptoMailAcknowledgmentError extends Error {
  constructor(
    message: string,
    readonly reason: 'http-request' | 'http-status' | 'unreadable-acknowledgment' | 'invalid-acknowledgment',
    readonly httpStatus?: number,
    readonly receiptChecks?: ZeptoMailReceiptChecks,
  ) {
    super(message);
  }
}

const sendEndpoints = new Set([
  'https://cpaas.zoho.com/v1.1/email',
  'https://cpaas.zoho.eu/v1.1/email',
  'https://cpaas.zoho.com.au/v1.1/email',
  'https://cpaas.zoho.in/v1.1/email',
  'https://cpaas.zoho.com.cn/v1.1/email',
  'https://cpaas.zoho.jp/v1.1/email',
  'https://api.zeptomail.com/v1.1/email',
]);
const singleAddress = /^[^@\s,;<>\p{Cc}]+@[^@\s,;<>\p{Cc}]+\.[^@\s,;<>\p{Cc}]+$/u;
const receiptPrefix = 'zeptomail:';
const maximumResponseBytes = 16_384;

export function readZeptoMailSettings(environment: NodeJS.ProcessEnv): ZeptoMailSettings {
  const apiUrl = environment.ZEPTOMAIL_API_URL?.trim();
  const sendToken = environment.ZEPTOMAIL_SEND_TOKEN?.trim();
  const fromAddress = environment.ZEPTOMAIL_FROM_ADDRESS?.trim();
  const replyToAddress = environment.ZEPTOMAIL_REPLY_TO_ADDRESS?.trim() || undefined;
  if (!apiUrl || !sendEndpoints.has(apiUrl)) {
    throw new Error('ZEPTOMAIL_API_URL must be a documented ZeptoMail send endpoint.');
  }
  if (!sendToken || !/^[\x21-\x7e]+$/.test(sendToken)) {
    throw new Error('ZEPTOMAIL_SEND_TOKEN must contain the raw Agent send token.');
  }
  if (!fromAddress || !singleAddress.test(fromAddress)) {
    throw new Error('ZEPTOMAIL_FROM_ADDRESS must contain one sender address.');
  }
  if (replyToAddress && !singleAddress.test(replyToAddress)) {
    throw new Error('ZEPTOMAIL_REPLY_TO_ADDRESS must contain one mailbox address.');
  }
  return { apiUrl, sendToken, fromAddress, replyToAddress };
}

async function readReceipt(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error('Missing ZeptoMail response body.');
  const reader = response.body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maximumResponseBytes) throw new Error('ZeptoMail response exceeded its size limit.');
      chunks.push(part.value);
    }
    signal.throwIfAborted();
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createZeptoMailSender(settings: ZeptoMailSettings, request = globalThis.fetch) {
  return async ({
    to, subject, text, html, clientReference, fromAddress, omitReplyTo, replyToAddress, caseDeliveryId,
  }: EmailMessage, signal?: AbortSignal): Promise<string> => {
    // Match the queued recipient policy without rewriting the caller's address.
    canonicalEmail(to);
    if (!singleAddress.test(to)) throw new Error('Email recipient must contain one mailbox address.');
    if (caseDeliveryId !== undefined) {
      requireUuid(caseDeliveryId);
      if (clientReference !== caseDeliveryId) throw new Error('Case delivery reference must match the mail correlation identifier.');
    }
    if (fromAddress !== undefined && (typeof fromAddress !== 'string' || !singleAddress.test(fromAddress))) {
      throw new Error('Email From must contain one sender address.');
    }
    if (!omitReplyTo && replyToAddress !== undefined
      && (typeof replyToAddress !== 'string' || !singleAddress.test(replyToAddress))) {
      throw new Error('Email Reply-To must contain one mailbox address.');
    }
    const replyTo = omitReplyTo ? undefined : replyToAddress ?? settings.replyToAddress;
    const timeout = AbortSignal.timeout(10_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      requestSignal.throwIfAborted();
      response = await request(settings.apiUrl, {
        method: 'POST', cache: 'no-store', redirect: 'error', signal: requestSignal,
        headers: {
          Authorization: `Zoho-enczapikey ${settings.sendToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          from: { address: fromAddress ?? settings.fromAddress },
          to: [{ email_address: { address: to } }],
          subject, textbody: text, htmlbody: html || undefined,
          reply_to: replyTo ? [{ address: replyTo }] : undefined,
          client_reference: clientReference,
          mime_headers: caseDeliveryId ? { 'X-Jambo-Finance-Delivery-ID': caseDeliveryId } : undefined,
          track_opens: false,
          track_clicks: false,
        }),
      });
    } catch {
      throw new ZeptoMailAcknowledgmentError('ZeptoMail request did not return a confirmation.', 'http-request');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ZeptoMailAcknowledgmentError(`ZeptoMail returned HTTP ${response.status}.`, 'http-status', response.status);
    }

    let receipt: { data?: { code?: unknown }[]; request_id?: unknown } | null;
    try {
      receipt = await readReceipt(response, requestSignal) as typeof receipt;
    } catch {
      throw new ZeptoMailAcknowledgmentError('ZeptoMail returned an unreadable receipt.', 'unreadable-acknowledgment', response.status);
    }
    const requestId = receipt?.request_id;
    const code = Array.isArray(receipt?.data) && receipt.data.length === 1 ? receipt.data[0]?.code : undefined;
    const validRequestId = typeof requestId === 'string' && requestId.length <= 512 - receiptPrefix.length
      && /^[A-Za-z0-9._:-]+$/.test(requestId);
    const receiptChecks: ZeptoMailReceiptChecks = {
      code: code === 'EM_101' || code === 'EM_104' ? code : typeof code === 'string' ? 'other' : null,
      validRequestId,
    };
    // The live Send Email API also returned 201 with a valid EM_104 receipt.
    if (response.status !== 200 && response.status !== 201) {
      throw new ZeptoMailAcknowledgmentError(`ZeptoMail returned HTTP ${response.status}.`, 'http-status', response.status, receiptChecks);
    }
    if (code !== 'EM_104' || !validRequestId) {
      throw new ZeptoMailAcknowledgmentError('ZeptoMail did not return a valid acceptance receipt.', 'invalid-acknowledgment', response.status, receiptChecks);
    }
    // Preserve provider provenance alongside historical SES message IDs.
    return `${receiptPrefix}${requestId}`;
  };
}
