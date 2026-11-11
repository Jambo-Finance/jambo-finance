import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';

export type IdentityErrorCode = 'INVALID_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN'
  | 'IDENTITY_CHANGED' | 'REQUEST_KEY_REUSED' | 'IDENTITY_COLLECTION_UNAVAILABLE'
  | 'IDENTITY_UNAVAILABLE';

export function fail(code: IdentityErrorCode, status: 'BAD_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN'
  | 'CONFLICT' | 'SERVICE_UNAVAILABLE' = 'FORBIDDEN'): never {
  throw new APIError(status, { code });
}
export function identityOperationFailed(error: unknown): never {
  if (isAPIError(error)) {
    if (error.statusCode === 401) fail('UNAUTHORIZED', 'UNAUTHORIZED');
    if (error.statusCode === 403) fail('FORBIDDEN');
    if (['INVALID_REQUEST', 'IDENTITY_CHANGED', 'REQUEST_KEY_REUSED', 'IDENTITY_COLLECTION_UNAVAILABLE'].includes(error.body?.code ?? '')) throw error;
  }
  const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
    ?? (error as { code?: string })?.code;
  if (code && ['40001', '40P01', '55P03', '23505'].includes(code)) fail('IDENTITY_CHANGED', 'CONFLICT');
  fail('IDENTITY_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
}
export function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_REQUEST', 'BAD_REQUEST');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return input;
}
export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return value.toLowerCase();
}
export function revision(value: unknown, zero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (zero ? 0 : 1) || value >= 2_147_483_647) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return value;
}
export function text(value: unknown, maximum = 1024): string {
  if (typeof value !== 'string') fail('INVALID_REQUEST', 'BAD_REQUEST');
  const result = value.replace(/\r\n?/g, '\n').trim();
  if (!result || result !== result.toWellFormed() || result.includes('\u0000') || Buffer.byteLength(result) > maximum) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return result;
}
