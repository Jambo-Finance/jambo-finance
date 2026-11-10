const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireUuid(value: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new Error('Invalid mail correlation identifier.');
  return value;
}
export function canonicalOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('A canonical application origin is required.'); }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
    && url.port !== '' && Number(url.port) > 0;
  if (url.origin !== value || url.username || url.password || (!local && url.protocol !== 'https:')) {
    throw new Error('A canonical HTTPS or explicit local-loopback origin is required.');
  }
  return url.origin;
}
/** Contact canonicalization is never an identity or verification check. */
export function canonicalEmail(value: string): string {
  if (typeof value !== 'string' || value.trim() !== value || !value || Buffer.byteLength(value, 'utf8') > 320
    || /\s/u.test(value) || Array.from(value).some(character => {
      const code = character.charCodeAt(0);
      return code <= 31 || (code >= 127 && code <= 159);
    }) || !value.includes('@')) {
    throw new Error('A verified canonical mail recipient is required.');
  }
  return value.toLowerCase();
}
export function requireLocale(value: string): 'en' | 'sw' {
  if (value !== 'en' && value !== 'sw') throw new Error('Unsupported mail locale.');
  return value;
}
