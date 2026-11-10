import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { DeliveryRecord } from './contracts.js';

type ProofContext = Pick<DeliveryRecord, 'id' | 'sourceId' | 'ticketId' | 'requesterGuestId' | 'challengeGeneration' | 'recipientEmail' | 'expiresAt'>;
export function readDeliveryKey(value: string | undefined): Buffer {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('MAIL_DELIVERY_KEY must be a base64-encoded 32-byte key.');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw new Error('MAIL_DELIVERY_KEY must be a base64-encoded 32-byte key.');
  return key;
}
function associatedData(context: ProofContext): Buffer {
  if (!context.expiresAt || !Number.isFinite(context.expiresAt.getTime()) || !context.challengeGeneration || !context.requesterGuestId) {
    throw new Error('Complete proof delivery context is required.');
  }
  return Buffer.from(JSON.stringify(['general-support-code-v1', context.id, context.sourceId, context.ticketId,
    context.requesterGuestId, context.challengeGeneration, context.recipientEmail, context.expiresAt.toISOString()]), 'utf8');
}
export function encryptProofCode(code: string, context: ProofContext, key: Buffer): string {
  if (!/^\d{6}$/.test(code) || key.length !== 32) throw new Error('Invalid proof delivery payload.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}
export function decryptProofCode(payload: string, context: ProofContext, key: Buffer): string {
  if (typeof payload !== 'string' || payload.length > 256 || key.length !== 32) throw new Error('Invalid proof delivery payload.');
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1' || parts.slice(1).some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Invalid proof delivery payload.');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length !== 6) throw new Error('Invalid proof delivery payload.');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(associatedData(context));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  try {
    const code = plaintext.toString('utf8');
    if (!/^\d{6}$/.test(code)) throw new Error('Invalid proof delivery payload.');
    return code;
  } finally { plaintext.fill(0); }
}


export const casePayloadMaximumBytes = 524_288;
export const caseCiphertextMaximumBytes = 786_432;
type CaseContext = Pick<DeliveryRecord, 'id' | 'sourceId' | 'taxFilingCaseId' | 'caseMessageId'
  | 'requesterUserId' | 'membershipRevision' | 'casePayloadHash' | 'recipientEmail' | 'locale' | 'origin' | 'expiresAt'>;
export type CaseReplyPayload = Readonly<{ subject: string; html: string; text: string }>;

function caseAssociatedData(context: CaseContext): Buffer {
  if (!context.taxFilingCaseId || !context.caseMessageId || !context.requesterUserId
    || !Number.isSafeInteger(context.membershipRevision) || context.membershipRevision! < 1
    || !context.casePayloadHash || !/^[0-9a-f]{64}$/.test(context.casePayloadHash)
    || !context.expiresAt || !Number.isFinite(context.expiresAt.getTime())) throw new Error('Complete case delivery context is required.');
  return Buffer.from(JSON.stringify(['tax-filing-case-reply-v1', context.id, context.sourceId,
    context.taxFilingCaseId, context.caseMessageId, context.requesterUserId, context.membershipRevision,
    context.recipientEmail, context.locale, context.origin, context.expiresAt.toISOString(), context.casePayloadHash]), 'utf8');
}
function validateCasePayload(value: unknown, context: CaseContext): CaseReplyPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid case delivery payload.');
  const payload = value as Record<string, unknown>;
  if (Object.keys(payload).length !== 3 || ['subject','html','text'].some(key => typeof payload[key] !== 'string'
    || !(payload[key] as string).trim() || (payload[key] as string).includes('\u0000')
    || Buffer.from(payload[key] as string, 'utf8').toString('utf8') !== payload[key])) throw new Error('Invalid case delivery payload.');
  const result = payload as unknown as CaseReplyPayload;
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(result.subject) || Buffer.byteLength(result.subject, 'utf8') > 998
    || Buffer.byteLength(JSON.stringify(result), 'utf8') > casePayloadMaximumBytes) throw new Error('Invalid case delivery payload.');
  const actionUrl = `${context.origin}/${context.locale}/account/tax-filing-cases/${context.taxFilingCaseId}/conversation`;
  if (!result.html.includes(actionUrl) || !result.text.includes(actionUrl)) throw new Error('Case delivery must retain its exact portal destination.');
  if (hashCaseReply(result) !== context.casePayloadHash) throw new Error('Case delivery payload digest does not match.');
  return result;
}
export function hashCaseReply(payload: CaseReplyPayload): string {
  return createHash('sha256').update(JSON.stringify([payload.subject, payload.html, payload.text]), 'utf8').digest('hex');
}
export function encryptCaseReply(payload: CaseReplyPayload, context: CaseContext, key: Buffer): string {
  if (key.length !== 32) throw new Error('Invalid case delivery key.');
  const plain = Buffer.from(JSON.stringify(validateCasePayload(payload, context)), 'utf8');
  try {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(caseAssociatedData(context));
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    return ['case-v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
  } finally { plain.fill(0); }
}
export function decryptCaseReply(payload: string, context: CaseContext, key: Buffer): CaseReplyPayload {
  if (typeof payload !== 'string' || Buffer.byteLength(payload, 'utf8') > caseCiphertextMaximumBytes || key.length !== 32) throw new Error('Invalid case delivery payload.');
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== 'case-v1' || parts.slice(1).some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Invalid case delivery payload.');
  const iv = Buffer.from(parts[1], 'base64url'), tag = Buffer.from(parts[2], 'base64url'), ciphertext = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > casePayloadMaximumBytes) throw new Error('Invalid case delivery payload.');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(caseAssociatedData(context)); decipher.setAuthTag(tag);
  const opened = decipher.update(ciphertext);
  let tail: Buffer | undefined;
  try {
    tail = decipher.final();
    const plain = Buffer.concat([opened, tail]);
    try { return validateCasePayload(JSON.parse(plain.toString('utf8')), context); }
    finally { plain.fill(0); }
  } finally { opened.fill(0); tail?.fill(0); }
}
