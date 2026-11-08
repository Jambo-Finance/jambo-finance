import { isIP } from 'node:net';

// Development admission only. These settings never read an Auth secret, DB URL
// or email credential. Header checks cannot authenticate the upstream peer;
// the selected ngrok agent forwards to the configured localhost upstream.
function exactOrigin(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const origin = new URL(value);
    return origin.origin === value && !origin.username && !origin.password ? origin : undefined;
  } catch { return undefined; }
}

function isLocalHttpOrigin(origin: URL): boolean {
  return origin.protocol === 'http:' && origin.hostname === 'localhost'
    && Boolean(origin.port) && Number(origin.port) > 0;
}

function localAuthenticationConfiguration(): { origin: URL; upstream?: URL } | undefined {
  if (process.env.NODE_ENV !== 'development' || process.env.JAMBO_LOCAL_AUTH_ENABLED !== 'true') return undefined;
  const origin = exactOrigin(process.env.BETTER_AUTH_URL);
  if (!origin) return undefined;
  if (isLocalHttpOrigin(origin)) return { origin };
  // This family limits the selectable development provider. Requests still
  // match the FULL configured origin below, never a wildcard suffix.
  if (origin.protocol !== 'https:' || origin.port
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ngrok-free\.dev$/.test(origin.hostname)) return undefined;
  const upstream = exactOrigin(process.env.JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN);
  return upstream && isLocalHttpOrigin(upstream) ? { origin, upstream } : undefined;
}

export function getLocalAuthenticationOrigin(): string | undefined {
  return localAuthenticationConfiguration()?.origin.origin;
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

function hasNgrokForwarding(headers: Headers, origin: URL, upstream: URL): boolean {
  if (headers.has('forwarded') || headers.get('x-forwarded-host') !== origin.host
    || headers.get('x-forwarded-proto') !== 'https'
    || headers.get('x-forwarded-port') !== upstream.port) return false;
  const clientIp = headers.get('x-forwarded-for');
  // ngrok appends caller-supplied values. Only the observed single-agent shape
  // is admitted, preventing an injected first IP/proto from reaching Better Auth.
  if (!clientIp || clientIp.includes('%') || !isIP(clientIp)) return false;
  const realIp = headers.get('x-real-ip');
  return realIp === null || realIp === clientIp;
}

function admittedRequestOrigin(request: Request): URL | undefined {
  const configuration = localAuthenticationConfiguration();
  if (!configuration) return undefined;
  const { origin, upstream } = configuration;
  let url: URL;
  try { url = new URL(request.url); } catch { return undefined; }
  if (request.headers.get('host') !== origin.host) return undefined;
  if (upstream) {
    // Next derives this URL from x-forwarded-proto + its CLI hostname/port.
    // Validate that raw transport shape before replacing it with public origin.
    if ((url.origin !== origin.origin && !(url.protocol === 'https:' && url.host === upstream.host))
      || !hasNgrokForwarding(request.headers, origin, upstream)) return undefined;
  } else if (url.origin !== origin.origin || !hasLoopbackForwarding(request.headers, origin)) return undefined;
  const suppliedOrigin = request.headers.get('origin');
  if (suppliedOrigin !== null && suppliedOrigin !== origin.origin) return undefined;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    if (suppliedOrigin !== origin.origin) return undefined;
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite !== null && fetchSite !== 'same-origin') return undefined;
  }
  return origin;
}

export function isLocalAuthenticationRequest(request: Request): boolean {
  return Boolean(admittedRequestOrigin(request));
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
  return allowedNativeEndpoint(request.method, new URL(request.url).pathname);
}

function allowedNativeEndpoint(method: string, pathname: string): boolean {
  return method === 'GET' ? nativeGetPaths.has(pathname)
    : method === 'POST' && nativePostPaths.has(pathname);
}

/** Validate the original request first; only then restore ngrok's public URL. */
export function admitLocalAuthenticationRequest(
  request: Request,
  surface: 'native' | 'onboarding',
): Request | undefined {
  const url = new URL(request.url);
  const allowed = surface === 'native' ? allowedNativeEndpoint(request.method, url.pathname)
    : surface === 'onboarding' && (
      (request.method === 'GET' && url.pathname === '/api/onboarding/status')
      || (request.method === 'POST' && url.pathname === '/api/onboarding/acknowledge-recovery-codes')
    );
  if (!allowed) return undefined;
  const origin = admittedRequestOrigin(request);
  if (!origin) return undefined;
  if (url.origin === origin.origin) return request;
  return new Request(new URL(url.pathname + url.search, origin), request);
}

export function isLocalAuthenticationPagePath(pathname: string): boolean {
  return /^\/(?:en|sw)\/(?:register|verify-email|sign-in|challenge|setup-authenticator|recovery-codes|setup-passkey|setup-complete)\/?$/.test(pathname);
}
