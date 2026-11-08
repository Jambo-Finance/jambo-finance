import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { Request } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = await readFile(path.join(app, 'src/configuration/local-authentication.ts'), 'utf8');
const compiled = typescript.transpileModule(source, { compilerOptions: {
  module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
} }).outputText;
const origin = 'http://localhost:3000';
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
