import { APIError, isAPIError } from 'better-auth/api';
import { isGeneralSupportCategory, supportCategoryRequiresDetails, type GeneralSupportCategory } from '../../lib/general-support-topics';
import en from '../../../message-catalogs/general-support/guest/en.json';
import sw from '../../../message-catalogs/general-support/guest/sw.json';

export function invalidInput(): never {
  throw new APIError('BAD_REQUEST', { code: 'GENERAL_SUPPORT_INVALID_INPUT' });
}
export function accessDenied(): never {
  // Missing and inaccessible ticket identifiers have the same response.
  throw new APIError('FORBIDDEN', { code: 'GENERAL_SUPPORT_ACCESS_DENIED' });
}
export function changed(code = 'GENERAL_SUPPORT_CHANGED'): never {
  throw new APIError('CONFLICT', { code });
}
export function unavailable(): never {
  throw new APIError('SERVICE_UNAVAILABLE', { code: 'GENERAL_SUPPORT_UNAVAILABLE' });
}
export function operationFailed(error: unknown): never {
  if (isAPIError(error)) throw error;
  const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
    ?? (error as { code?: string })?.code;
  if (code && ['40001', '40P01', '55P03', '23505'].includes(code)) changed('GENERAL_SUPPORT_BUSY');
  unavailable();
}
export function inputObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidInput();
  if (Object.keys(value).some(key => !keys.includes(key))) invalidInput();
  return value as Record<string, unknown>;
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) invalidInput();
  return value.toLowerCase();
}
export function accountId(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value) invalidInput();
  return value;
}
export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) invalidInput();
  return value;
}
export function boundedText(value: unknown, maximumBytes: number): string {
  if (typeof value !== 'string') invalidInput();
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text || Buffer.byteLength(text, 'utf8') > maximumBytes || text.includes('\u0000')
    || text !== text.toWellFormed()) invalidInput();
  return text;
}
export function ticketCategory(value: unknown): GeneralSupportCategory | null {
  if (value === undefined || value === null) return null;
  if (!isGeneralSupportCategory(value)) invalidInput();
  return value;
}
/** Creation-only defaults. Replies continue to require actual nonempty text.
 * Explicit categories never replace the separately validated recovery marker. */
export function ticketCreationFields(input: Record<string, unknown>, locale: 'en' | 'sw', recovery = false) {
  const category = ticketCategory(input.category), labels = locale === 'sw' ? sw : en;
  const omitted = (value: unknown) => value === undefined || (typeof value === 'string' && !value.trim());
  const subject = boundedText(category && omitted(input.subject) ? labels[category] : input.subject, 512);
  const summary = category === 'lostAuthenticator' && recovery ? labels.authenticatorRequest : category ? labels[category] : undefined;
  const body = boundedText(!supportCategoryRequiresDetails(category) && omitted(input.body) ? summary : input.body, 32768);
  return { category, subject, body };
}
export function verifiedEmail(value: unknown): string {
  const email = boundedText(value, 320);
  if (Array.from(email).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) invalidInput();
  // Syntax/contact verification belongs to the proof/account owner. Equality
  // of this contact string never confers ownership of any other ticket.
  return email;
}
export function pageInput(value: unknown) {
  const input = inputObject(value, ['afterId', 'limit']);
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();
  return { afterId: input.afterId === undefined ? undefined : uuid(input.afterId), limit };
}
export function messagePage(input: Record<string, unknown>) {
  const after = input.after ?? '0';
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();
  return { after: BigInt(after), limit };
}
