import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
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
