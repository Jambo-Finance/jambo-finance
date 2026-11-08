import { isIP } from 'node:net';

// Local HTTP admission only. These public settings never read or expose an Auth
// secret, database URL or email credential. The dev server must bind loopback;
// proxy headers supplement that network boundary, not prove a remote peer's IP.
export function getLocalAuthenticationOrigin(): string | undefined {
  if (process.env.NODE_ENV !== 'development' || process.env.JAMBO_LOCAL_AUTH_ENABLED !== 'true') return undefined;
  const value = process.env.BETTER_AUTH_URL;
  if (!value) return undefined;
  try {
    const origin = new URL(value);
    if (origin.protocol !== 'http:' || origin.hostname !== 'localhost' || !origin.port || Number(origin.port) < 1
      || origin.origin !== value || origin.username || origin.password) return undefined;
    return origin.origin;
  } catch { return undefined; }
}

function isLoopbackAddress(address: string): boolean {
  if (isIP(address) === 4) return address.startsWith('127.');
  if (isIP(address) !== 6 || address.includes('%')) return false;
  try {
    const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    return normalized === '::1' || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(normalized);
  } catch { return false; }
}

function hasLoopbackForwarding(headers: Headers, origin: URL): boolean {
  // Next's direct server supplies x-forwarded-* values. No external proxy is
  // selected for local Auth, so RFC7239 Forwarded is intentionally unsupported.
  if (headers.has('forwarded')) return false;
  for (const [name, expected] of [
    ['x-forwarded-host', origin.host], ['x-forwarded-proto', origin.protocol.slice(0, -1)],
    ['x-forwarded-port', origin.port],
  ]) {
    const value = headers.get(name);
    if (value !== null && value !== expected) return false;
  }
  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor !== null && !forwardedFor.split(',').every(value => isLoopbackAddress(value.trim()))) return false;
  const realIp = headers.get('x-real-ip');
  return realIp === null || isLoopbackAddress(realIp);
}

export function isLocalAuthenticationRequest(request: Request): boolean {
  const configured = getLocalAuthenticationOrigin();
  if (!configured) return false;
  const origin = new URL(configured);
  let url: URL;
  try { url = new URL(request.url); } catch { return false; }
  if (url.origin !== configured || request.headers.get('host') !== origin.host
    || !hasLoopbackForwarding(request.headers, origin)) return false;
  const suppliedOrigin = request.headers.get('origin');
  if (suppliedOrigin !== null && suppliedOrigin !== configured) return false;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    if (suppliedOrigin !== configured) return false;
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite !== null && fetchSite !== 'same-origin') return false;
  }
  return true;
}

const nativeGetPaths = new Set([
  '/api/auth/get-session', '/api/auth/verify-email',
  '/api/auth/passkey/generate-register-options', '/api/auth/passkey/generate-authenticate-options',
]);
const nativePostPaths = new Set([
  '/api/auth/sign-up/email', '/api/auth/sign-in/email', '/api/auth/send-verification-email', '/api/auth/sign-out',
  '/api/auth/two-factor/enable', '/api/auth/two-factor/get-totp-uri', '/api/auth/two-factor/verify-totp',
  '/api/auth/two-factor/generate-backup-codes', '/api/auth/two-factor/verify-backup-code',
  '/api/auth/passkey/verify-registration', '/api/auth/passkey/verify-authentication',
]);

/** Explicitly selected native operations only; production admission is always false. */
export function isAllowedLocalAuthenticationEndpoint(request: Request): boolean {
  if (!isLocalAuthenticationRequest(request)) return false;
  const pathname = new URL(request.url).pathname;
  return request.method === 'GET' ? nativeGetPaths.has(pathname)
    : request.method === 'POST' && nativePostPaths.has(pathname);
}

export function isLocalAuthenticationPagePath(pathname: string): boolean {
  return /^\/(?:en|sw)\/(?:register|verify-email|sign-in|challenge|setup-authenticator|recovery-codes|setup-passkey|setup-complete)\/?$/.test(pathname);
}
