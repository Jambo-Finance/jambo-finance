import { isIP } from 'node:net';

// Admission reads public instance/transport settings only, never Auth secrets,
// database URLs or email credentials. Forwarding headers do not authenticate a
// proxy: deployed web must remain private behind the trusted Nginx ingress.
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

type AuthenticationConfiguration =
  | { transport: 'loopback'; origin: URL }
  | { transport: 'ngrok'; origin: URL; upstream: URL }
  | { transport: 'nginx'; origin: URL; internalOrigins: readonly string[] };

function localAuthenticationConfiguration(): AuthenticationConfiguration | undefined {
  if (process.env.NODE_ENV !== 'development' || process.env.JAMBO_LOCAL_AUTH_ENABLED !== 'true') return undefined;
  const origin = exactOrigin(process.env.BETTER_AUTH_URL);
  if (!origin) return undefined;
  if (isLocalHttpOrigin(origin)) return { transport: 'loopback', origin };
  // This family limits the selectable development provider. Requests still
  // match the FULL configured origin below, never a wildcard suffix.
  if (origin.protocol !== 'https:' || origin.port
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ngrok-free\.dev$/.test(origin.hostname)) return undefined;
  const upstream = exactOrigin(process.env.JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN);
  return upstream && isLocalHttpOrigin(upstream) ? { transport: 'ngrok', origin, upstream } : undefined;
}

/** Local redirect configuration only; deployed HTTPS never uses ngrok aliases. */
export function getLocalAuthenticationOrigin(): string | undefined {
  return localAuthenticationConfiguration()?.origin.origin;
}

function isHttpsDnsOrigin(origin: URL): boolean {
  return origin.protocol === 'https:' && !origin.port && !isIP(origin.hostname)
    && origin.hostname.length <= 253 && !origin.hostname.endsWith('.localhost')
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(origin.hostname);
}

function internalServerOrigins(): readonly string[] | undefined {
  // Next's server hostname/port are operator-owned runtime settings, not request
  // headers. Docker selects 0.0.0.0:3000; next start can use localhost instead.
  const hostname = process.env.HOSTNAME ?? 'localhost';
  const port = process.env.PORT ?? '3000';
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return undefined;
  const ip = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (!isIP(ip) && (hostname.length > 253
    || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(hostname))) return undefined;
  let server: URL;
  try { server = new URL(`http://${hostname}:${port}`); } catch { return undefined; }
  if (server.hostname !== hostname || (server.port || '80') !== port || server.username || server.password
    || server.pathname !== '/' || server.search || server.hash) return undefined;
  return ['http:', 'https:'].flatMap(protocol => [
    new URL(`${protocol}//localhost:${port}`).origin,
    new URL(`${protocol}//${hostname}:${port}`).origin,
  ]);
}

function authenticationConfiguration(): AuthenticationConfiguration | undefined {
  const local = localAuthenticationConfiguration();
  if (local) return local;
  const origin = exactOrigin(process.env.BETTER_AUTH_URL);
  if (!origin || !isHttpsDnsOrigin(origin)) return undefined;
  // Preserve the existing developer-controlled ngrok admission/upstream rather
  // than reinterpret a disabled or incomplete local tunnel as deployed Nginx.
  if (process.env.NODE_ENV === 'development' && origin.hostname.endsWith('.ngrok-free.dev')) return undefined;
  const internalOrigins = internalServerOrigins();
  return internalOrigins ? { transport: 'nginx', origin, internalOrigins } : undefined;
}

export function getAuthenticationOrigin(): string | undefined {
  return authenticationConfiguration()?.origin.origin;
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

function hasNginxForwarding(headers: Headers, origin: URL): boolean {
  if (headers.has('forwarded') || headers.has('cf-connecting-ip') || headers.has('true-client-ip')
    || headers.get('x-forwarded-host') !== origin.host
    || headers.get('x-forwarded-proto') !== 'https'
    || headers.get('x-forwarded-port') !== '443') return false;
  const clientIp = headers.get('x-forwarded-for');
  // Nginx replaces incoming forwarding values; no comma chain or optional
  // disagreeing IP header may reach the maintained Auth rate limiter.
  return Boolean(clientIp && !clientIp.includes('%') && isIP(clientIp)
    && headers.get('x-real-ip') === clientIp);
}

function admittedRequestOrigin(request: Request): URL | undefined {
  const configuration = authenticationConfiguration();
  if (!configuration) return undefined;
  const { origin } = configuration;
  let url: URL;
  try { url = new URL(request.url); } catch { return undefined; }
  if (request.headers.get('host') !== origin.host) return undefined;
  if (configuration.transport === 'ngrok') {
    // Next derives this URL from x-forwarded-proto + its CLI hostname/port.
    // Validate that raw transport shape before replacing it with public origin.
    if ((url.origin !== origin.origin && !(url.protocol === 'https:' && url.host === configuration.upstream.host))
      || !hasNgrokForwarding(request.headers, origin, configuration.upstream)) return undefined;
  } else if (configuration.transport === 'nginx') {
    if ((url.origin !== origin.origin && !configuration.internalOrigins.includes(url.origin))
      || !hasNginxForwarding(request.headers, origin)) return undefined;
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

export function isAuthenticationRequest(request: Request): boolean {
  return Boolean(admittedRequestOrigin(request));
}

function requestWithPublicOrigin(request: Request, origin: URL): Request {
  const url = new URL(request.url);
  if (url.origin === origin.origin) return request;
  // Assign URL fields so a leading // in the path cannot replace the trusted host.
  const publicUrl = new URL(origin.origin);
  publicUrl.pathname = url.pathname;
  publicUrl.search = url.search;
  publicUrl.hash = url.hash;
  return new Request(publicUrl, request);
}

/** Transport validation only. The caller still selects routes and authorizes data/actions. */
export function validateResourceRequest(request: Request): Request | undefined {
  const origin = admittedRequestOrigin(request);
  if (!origin) return undefined;
  const suppliedOrigin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  // Resource reads are browser same-origin requests, unlike an email verification
  // navigation. Keep that exception confined to the existing native Auth routes.
  const safeRead = request.method === 'GET' && suppliedOrigin === null && fetchSite === 'same-origin';
  if ((suppliedOrigin !== origin.origin && !safeRead)
    || (fetchSite !== null && fetchSite !== 'same-origin')) return undefined;
  return requestWithPublicOrigin(request, origin);
}

const nativeGetPaths = new Set([
  '/api/auth/get-session', '/api/auth/verify-email',
  '/api/auth/passkey/generate-register-options', '/api/auth/passkey/generate-authenticate-options',
]);
const nativePostPaths = new Set([
  '/api/auth/sign-up/email', '/api/auth/sign-in/email', '/api/auth/sign-out',
  '/api/auth/email-otp/send-verification-otp', '/api/auth/email-otp/verify-email',
  '/api/auth/request-password-reset', '/api/auth/reset-password',
  '/api/auth/two-factor/enable', '/api/auth/two-factor/get-totp-uri', '/api/auth/two-factor/verify-totp',
  '/api/auth/two-factor/generate-backup-codes', '/api/auth/two-factor/verify-backup-code',
  '/api/auth/passkey/verify-registration', '/api/auth/passkey/verify-authentication',
]);

export const authenticatorReplacementEndpoints = {
  start: '/authenticator-replacement/start',
  confirm: '/authenticator-replacement/confirm',
  cancel: '/authenticator-replacement/cancel',
} as const;
const authenticatorReplacementPaths = new Set(Object.values(authenticatorReplacementEndpoints).map(path => `/api/auth${path}`));

/** Expose only the selected native endpoint/method pairs at this instance. */
export function isAllowedAuthenticationEndpoint(request: Request): boolean {
  if (!isAuthenticationRequest(request)) return false;
  return allowedNativeEndpoint(request.method, new URL(request.url));
}

function allowedNativeEndpoint(method: string, { pathname, search, hash }: URL): boolean {
  if (authenticatorReplacementPaths.has(pathname)) return method === 'POST' && !search && !hash;
  // The maintained reset email visits one token segment before returning to its
  // trusted localized page. Token validity/expiry still belongs to Better Auth.
  const resetLink = /^\/api\/auth\/reset-password\/[A-Za-z0-9_-]{1,512}$/.test(pathname);
  return method === 'GET' ? nativeGetPaths.has(pathname) || resetLink
    : method === 'POST' && nativePostPaths.has(pathname);
}

/** Validate transport/origin first, then restore the exact public instance URL. */
export function admitAuthenticationRequest(
  request: Request,
  surface: 'native' | 'onboarding',
): Request | undefined {
  const url = new URL(request.url);
  const allowed = surface === 'native' ? allowedNativeEndpoint(request.method, url)
    : surface === 'onboarding' && (
      (request.method === 'GET' && url.pathname === '/api/onboarding/status')
      || (request.method === 'POST' && url.pathname === '/api/onboarding/acknowledge-recovery-codes')
      || (request.method === 'POST' && url.pathname === '/api/onboarding/recover-authenticator'
        && !url.search && !url.hash)
    );
  if (!allowed) return undefined;
  const origin = admittedRequestOrigin(request);
  if (!origin) return undefined;
  return requestWithPublicOrigin(request, origin);
}

export function isAuthenticationPagePath(pathname: string): boolean {
  return /^\/(?:en|sw)\/(?:register|verify-email|sign-in|get-help-signing-in|challenge|forgot-password|reset-password|replace-authenticator|setup-authenticator|recovery-codes|setup-passkey|setup-complete)\/?$/.test(pathname);
}
