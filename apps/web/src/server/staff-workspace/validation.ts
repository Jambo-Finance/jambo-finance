import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { APIError } from 'better-auth/api';
import type { WorkspaceErrorCode } from './contracts';

export function fail(code: WorkspaceErrorCode, status: 'BAD_REQUEST' | 'FORBIDDEN' | 'CONFLICT' | 'SERVICE_UNAVAILABLE' = 'FORBIDDEN'): never {
  throw new APIError(status, { code });
}
export function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return value as Record<string, unknown>;
}
export function text(value: unknown, bytes = 1024): string {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0')) fail('INVALID_REQUEST', 'BAD_REQUEST');
  const result = value.trim();
  if (!result || Buffer.byteLength(result) > bytes) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return result;
}
export function uuid(value: unknown): string {
  const result = text(value, 36);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(result)) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return result.toLowerCase();
}
export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value >= 2147483647) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return value;
}
export function email(value: unknown): string {
  const result = text(value, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return result;
}
export function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function payloadHash(value: unknown): string { return hash(JSON.stringify(value)); }
