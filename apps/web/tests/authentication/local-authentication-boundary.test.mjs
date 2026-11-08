import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { AbortController, Request } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = await readFile(path.join(app, 'src/configuration/local-authentication.ts'), 'utf8');
const compiled = typescript.transpileModule(source, { compilerOptions: {
  module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
} }).outputText;
const origin = 'http://localhost:3000';
const ngrokOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
const ngrokHost = new URL(ngrokOrigin).host;
const ngrokSettings = { BETTER_AUTH_URL: ngrokOrigin, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: origin };
function load(overrides = {}) {
  const exports = {};
  const env = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin, ...overrides };
  new Function('exports', 'process', 'require', compiled)(exports, { env }, name => {
    assert.equal(name, 'node:net'); return { isIP };
  });
  return exports;
}
function request(pathname = '/api/auth/get-session', { urlOrigin = origin, method = 'GET', headers = {} } = {}) {
  return new Request(urlOrigin + pathname, { method, headers: {
    host: new URL(urlOrigin).host, ...(method === 'POST' ? { origin } : {}), ...headers,
  } });
}
function ngrokRequest(pathname = '/api/auth/get-session', {
  urlOrigin = 'https://localhost:3000', method = 'GET', headers = {}, body, signal,
} = {}) {
  return new Request(urlOrigin + pathname, { method, body, signal, headers: {
    host: ngrokHost, 'x-forwarded-host': ngrokHost, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
    ...(method === 'POST' ? { origin: ngrokOrigin } : {}), ...headers,
  } });
}

test('local Auth requires explicit development opt-in before an origin is returned', () => {
  for (const NODE_ENV of ['production', 'test', undefined]) {
    assert.equal(load({ NODE_ENV }).getLocalAuthenticationOrigin(), undefined);
    assert.equal(load({ NODE_ENV }).isAllowedLocalAuthenticationEndpoint(request()), false);
  }
  for (const JAMBO_LOCAL_AUTH_ENABLED of [undefined, 'false', '1', 'TRUE', '']) {
    assert.equal(load({ JAMBO_LOCAL_AUTH_ENABLED }).getLocalAuthenticationOrigin(), undefined);
  }
  assert.equal(load().getLocalAuthenticationOrigin(), origin);
});

test('only a canonical HTTP localhost origin with explicit nondefault port is accepted', () => {
  for (const BETTER_AUTH_URL of [undefined, '', 'http://localhost', 'http://localhost:80',
    'https://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000',
    'http://192.168.1.94:3000', 'https://example.ngrok-free.dev',
    'http://localhost:3000/', 'http://localhost:3000/path', 'http://localhost:3000?x=1',
    'http://localhost:3000#x', 'http://owner:secret@localhost:3000',
    'http://LOCALHOST:3000', ' http://localhost:3000', 'http://localhost:03000',
    'http://localhost:0', 'http://localhost:65536']) {
    const config = load({ BETTER_AUTH_URL });
    assert.equal(config.getLocalAuthenticationOrigin(), undefined, String(BETTER_AUTH_URL));
    assert.equal(config.isLocalAuthenticationRequest(request()), false);
  }
  assert.equal(load({ BETTER_AUTH_URL: 'http://localhost:65535' }).getLocalAuthenticationOrigin(), 'http://localhost:65535');
});

test('request URL and Host must both match the configured canonical origin', () => {
  const config = load();
  assert.equal(config.isLocalAuthenticationRequest(request()), true);
  for (const urlOrigin of ['http://127.0.0.1:3000', 'http://localhost:3001', 'https://localhost:3000', 'https://example.ngrok-free.dev']) {
    assert.equal(config.isLocalAuthenticationRequest(request(undefined, { urlOrigin, headers: { host: 'localhost:3000' } })), false);
  }
  for (const host of ['', 'localhost', 'localhost:3001', '127.0.0.1:3000', 'example.ngrok-free.dev', 'localhost:3000,evil.test']) {
    assert.equal(config.isLocalAuthenticationRequest(request(undefined, { headers: { host } })), false);
  }
});

test('ordinary Next loopback forwarding is accepted across valid IPv4/IPv6 forms', () => {
  const config = load();
  for (const ip of ['127.0.0.1', '127.0.0.2', '127.255.255.255', '::1', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '127.0.0.1, ::1']) {
    assert.equal(config.isLocalAuthenticationRequest(request(undefined, { headers: {
      'x-forwarded-host': 'localhost:3000', 'x-forwarded-proto': 'http', 'x-forwarded-port': '3000',
      'x-forwarded-for': ip,
    } })), true, ip);
  }
});

test('public, malformed and mixed forwarded peer chains are rejected', () => {
  const config = load();
  for (const ip of ['', 'unknown', 'localhost', '127.1', '0x7f000001', '127.0.0.999',
    '127.0.0.1:3000', '192.168.1.94', '203.0.113.3', '::', '2001:db8::1',
    '::ffff:192.168.1.94', '::1%lo0', '127.0.0.1,203.0.113.3', '127.0.0.1,', ',::1']) {
    assert.equal(config.isLocalAuthenticationRequest(request(undefined, { headers: { 'x-forwarded-for': ip } })), false, ip);
  }
});

test('proxy origin, port, real-IP and unsupported RFC Forwarded headers fail closed', () => {
  const config = load();
  for (const headers of [
    { 'x-forwarded-host': 'example.ngrok-free.dev' }, { 'x-forwarded-host': 'localhost:3000,evil.test' },
    { 'x-forwarded-proto': 'https' }, { 'x-forwarded-proto': 'http,https' },
    { 'x-forwarded-port': '443' }, { 'x-real-ip': '203.0.113.3' },
    { 'x-real-ip': '127.0.0.1,::1' }, { forwarded: 'for=127.0.0.1;host=localhost:3000;proto=http' },
  ]) assert.equal(config.isLocalAuthenticationRequest(request(undefined, { headers })), false);
  assert.equal(config.isLocalAuthenticationRequest(request(undefined, { headers: { 'x-real-ip': '::1' } })), true);
});

test('mutations require the exact Origin and reject cross-site Fetch Metadata', () => {
  const config = load();
  assert.equal(config.isLocalAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST' })), true);
  for (const originHeader of ['', 'null', 'https://evil.test', 'http://localhost:3001']) {
    assert.equal(config.isLocalAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST', headers: { origin: originHeader } })), false);
  }
  const noOrigin = request('/api/auth/sign-in/email', { method: 'POST' }); noOrigin.headers.delete('origin');
  assert.equal(config.isLocalAuthenticationRequest(noOrigin), false);
  for (const site of ['same-site', 'cross-site', 'none']) {
    assert.equal(config.isLocalAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST', headers: { 'sec-fetch-site': site } })), false);
  }
  assert.equal(config.isLocalAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } })), true);
});

test('email-link GET navigation remains compatible while supplied foreign Origins are rejected', () => {
  const config = load();
  assert.equal(config.isAllowedLocalAuthenticationEndpoint(request('/api/auth/verify-email?token=synthetic', {
    headers: { 'sec-fetch-site': 'cross-site' },
  })), true);
  assert.equal(config.isLocalAuthenticationRequest(request(undefined, { headers: { origin: 'https://evil.test' } })), false);
});

test('native exposure is restricted to selected endpoint and method pairs', () => {
  const config = load();
  const getPaths = ['get-session', 'verify-email', 'passkey/generate-register-options', 'passkey/generate-authenticate-options'];
  const postPaths = ['sign-up/email', 'sign-in/email', 'send-verification-email', 'sign-out',
    'two-factor/enable', 'two-factor/get-totp-uri', 'two-factor/verify-totp',
    'two-factor/generate-backup-codes', 'two-factor/verify-backup-code',
    'passkey/verify-registration', 'passkey/verify-authentication'];
  for (const pathname of getPaths) {
    assert.equal(config.isAllowedLocalAuthenticationEndpoint(request(`/api/auth/${pathname}`)), true);
    assert.equal(config.isAllowedLocalAuthenticationEndpoint(request(`/api/auth/${pathname}`, { method: 'POST' })), false);
  }
  for (const pathname of postPaths) {
    assert.equal(config.isAllowedLocalAuthenticationEndpoint(request(`/api/auth/${pathname}`, { method: 'POST' })), true);
    assert.equal(config.isAllowedLocalAuthenticationEndpoint(request(`/api/auth/${pathname}`)), false);
  }
  for (const pathname of ['ok', 'admin/list-users', 'change-password', 'request-password-reset',
    'delete-user', 'two-factor/disable', 'two-factor/send-otp', 'revoke-sessions',
    'passkey/delete-passkey', 'sign-up/email/']) {
    assert.equal(config.isAllowedLocalAuthenticationEndpoint(request(`/api/auth/${pathname}`, { method: 'POST' })), false, pathname);
  }
  for (const method of ['HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
    assert.equal(config.isAllowedLocalAuthenticationEndpoint(request('/api/auth/get-session', { method })), false);
  }
});

test('HTML path recognition is exact and does not expose adjacent preview or application paths', () => {
  const config = load();
  const pages = ['register', 'verify-email', 'sign-in', 'challenge', 'setup-authenticator', 'recovery-codes', 'setup-passkey', 'setup-complete'];
  for (const locale of ['en', 'sw']) for (const page of pages) {
    assert.equal(config.isLocalAuthenticationPagePath(`/${locale}/${page}`), true);
    assert.equal(config.isLocalAuthenticationPagePath(`/${locale}/${page}/`), true);
  }
  for (const pathname of ['/register', '/en', '/en/preview/slideshow', '/en/register/details', '/fr/register',
    '/en/register?x=1', '/en/registering', '/api/auth/sign-up/email']) {
    assert.equal(config.isLocalAuthenticationPagePath(pathname), false, pathname);
  }
});

test('ngrok HTTPS requires explicit canonical public origin and a canonical loopback upstream', () => {
  const config = load(ngrokSettings);
  assert.equal(config.getLocalAuthenticationOrigin(), ngrokOrigin);
  for (const BETTER_AUTH_URL of ['http://' + ngrokHost, ngrokOrigin + '/', ngrokOrigin + ':443',
    ngrokOrigin + '?x=1', 'https://sub.' + ngrokHost, 'https://example.ngrok-free.dev.evil.test',
    'https://example.ngrok-free.app', 'https://-example.ngrok-free.dev']) {
    assert.equal(load({ ...ngrokSettings, BETTER_AUTH_URL }).getLocalAuthenticationOrigin(), undefined, BETTER_AUTH_URL);
  }
  for (const JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN of [undefined, '', origin + '/', 'http://localhost',
    'https://localhost:3000', 'http://127.0.0.1:3000', 'http://192.168.1.94:3000', 'http://localhost:0']) {
    assert.equal(load({ ...ngrokSettings, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN }).getLocalAuthenticationOrigin(), undefined);
  }
  for (const NODE_ENV of ['production', 'test']) {
    const closed = load({ ...ngrokSettings, NODE_ENV });
    assert.equal(closed.getLocalAuthenticationOrigin(), undefined);
    assert.equal(closed.admitLocalAuthenticationRequest(ngrokRequest(), 'native'), undefined);
  }
});

test('the observed ngrok and Next transport shape admits only the fully selected public host', () => {
  const config = load(ngrokSettings);
  assert.equal(config.isLocalAuthenticationRequest(ngrokRequest()), true);
  assert.equal(config.isLocalAuthenticationRequest(ngrokRequest(undefined, { urlOrigin: ngrokOrigin })), true);
  assert.equal(config.isLocalAuthenticationRequest(ngrokRequest(undefined, { headers: { 'x-forwarded-for': '203.0.113.8' } })), true);
  assert.equal(config.isLocalAuthenticationRequest(ngrokRequest(undefined, { headers: { 'x-real-ip': '2001:db8::8' } })), true);
  for (const urlOrigin of ['http://localhost:3000', 'https://localhost:3001', 'https://127.0.0.1:3000',
    'https://192.168.1.94:3000', 'https://other.ngrok-free.dev']) {
    assert.equal(config.isLocalAuthenticationRequest(ngrokRequest(undefined, { urlOrigin })), false, urlOrigin);
  }
  for (const host of ['localhost:3000', '127.0.0.1:3000', 'other.ngrok-free.dev', ngrokHost + ':443', ngrokHost + ',evil.test']) {
    assert.equal(config.isLocalAuthenticationRequest(ngrokRequest(undefined, { headers: { host } })), false, host);
  }
  // Another origin in the provider family can be selected explicitly, but that
  // never trusts requests to all other hosts in that family.
  assert.equal(load({ ...ngrokSettings, BETTER_AUTH_URL: 'https://other.ngrok-free.dev' })
    .isLocalAuthenticationRequest(ngrokRequest()), false);
});

test('ngrok rejects missing or injected forwarding values before the native handler can trust them', () => {
  const config = load(ngrokSettings);
  for (const name of ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-for']) {
    const input = ngrokRequest(); input.headers.delete(name);
    assert.equal(config.isLocalAuthenticationRequest(input), false, name);
  }
  for (const headers of [
    { 'x-forwarded-host': 'other.ngrok-free.dev' }, { 'x-forwarded-host': ngrokHost + ',evil.test' },
    { 'x-forwarded-proto': 'http' }, { 'x-forwarded-proto': 'http, https' }, { 'x-forwarded-proto': 'https,https' },
    { 'x-forwarded-port': '443' }, { 'x-forwarded-port': '3001' }, { 'x-forwarded-port': '3000,443' },
    { 'x-forwarded-for': '127.0.0.1,203.0.113.8' }, { 'x-forwarded-for': '203.0.113.8,' },
    { 'x-forwarded-for': 'unknown' }, { 'x-forwarded-for': '::1%lo0' }, { 'x-forwarded-for': '203.0.113.8:443' },
    { 'x-real-ip': '203.0.113.9' }, { forwarded: 'host=' + ngrokHost + ';proto=https' },
  ]) assert.equal(config.admitLocalAuthenticationRequest(ngrokRequest(undefined, { headers }), 'native'), undefined);
});

test('ngrok mutations retain exact Origin and Fetch Metadata checks while email-link navigation works', () => {
  const config = load(ngrokSettings);
  assert.ok(config.admitLocalAuthenticationRequest(ngrokRequest('/api/auth/sign-up/email', { method: 'POST' }), 'native'));
  const missing = ngrokRequest('/api/auth/sign-up/email', { method: 'POST' }); missing.headers.delete('origin');
  assert.equal(config.admitLocalAuthenticationRequest(missing, 'native'), undefined);
  for (const origin of ['', 'null', 'http://localhost:3000', 'https://other.ngrok-free.dev']) {
    assert.equal(config.admitLocalAuthenticationRequest(ngrokRequest('/api/auth/sign-up/email', {
      method: 'POST', headers: { origin },
    }), 'native'), undefined);
  }
  for (const value of ['cross-site', 'same-site', 'none']) {
    assert.equal(config.admitLocalAuthenticationRequest(ngrokRequest('/api/auth/sign-up/email', {
      method: 'POST', headers: { 'sec-fetch-site': value },
    }), 'native'), undefined);
  }
  const emailReturn = config.admitLocalAuthenticationRequest(ngrokRequest('/api/auth/verify-email?token=synthetic&callbackURL=%2Fsw%2Fverify-email', {
    headers: { 'sec-fetch-site': 'cross-site' },
  }), 'native');
  assert.equal(emailReturn.url, ngrokOrigin + '/api/auth/verify-email?token=synthetic&callbackURL=%2Fsw%2Fverify-email');
});

test('admission normalizes only selected endpoints and preserves native request body, cookies and cancellation', async () => {
  const config = load(ngrokSettings);
  const controller = new AbortController();
  const payload = '{"recoveryCodesVersion":"synthetic-batch"}';
  const input = ngrokRequest('/api/onboarding/acknowledge-recovery-codes', {
    method: 'POST', body: payload, signal: controller.signal,
    headers: { cookie: 'native-session=opaque; challenge=opaque', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
  });
  const admitted = config.admitLocalAuthenticationRequest(input, 'onboarding');
  assert.ok(admitted instanceof Request);
  assert.notEqual(admitted, input);
  assert.equal(admitted.url, ngrokOrigin + '/api/onboarding/acknowledge-recovery-codes');
  assert.equal(admitted.method, 'POST');
  assert.equal(admitted.headers.get('cookie'), input.headers.get('cookie'));
  assert.equal(admitted.headers.get('content-type'), 'application/json');
  assert.equal(admitted.headers.get('host'), ngrokHost);
  assert.equal(admitted.signal.aborted, false);
  controller.abort();
  assert.equal(admitted.signal.aborted, true);
  assert.equal(await admitted.text(), payload);
  assert.equal(input.url, 'https://localhost:3000/api/onboarding/acknowledge-recovery-codes');
  const canonical = ngrokRequest(undefined, { urlOrigin: ngrokOrigin });
  assert.equal(config.admitLocalAuthenticationRequest(canonical, 'native'), canonical);
  const direct = request();
  assert.equal(load().admitLocalAuthenticationRequest(direct, 'native'), direct);

  for (const [pathname, method, surface] of [
    ['/api/auth/two-factor/disable', 'POST', 'native'], ['/api/auth/sign-up/email', 'GET', 'native'],
    ['/api/onboarding/status', 'POST', 'onboarding'], ['/api/onboarding/unknown', 'POST', 'onboarding'],
    ['/api/auth/get-session', 'GET', 'onboarding'], ['/api/onboarding/status', 'GET', 'native'],
  ]) assert.equal(config.admitLocalAuthenticationRequest(ngrokRequest(pathname, { method }), surface), undefined);
  const rejected = ngrokRequest('/api/auth/sign-up/email', { method: 'POST', body: payload, headers: { origin: 'https://evil.test' } });
  assert.equal(config.admitLocalAuthenticationRequest(rejected, 'native'), undefined);
  assert.equal(rejected.bodyUsed, false);
  assert.equal(await rejected.text(), payload);
});
