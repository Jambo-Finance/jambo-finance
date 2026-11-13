import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { AbortController, Headers, Request } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = await readFile(path.join(app, 'src/configuration/authentication-access.ts'), 'utf8');
const compiled = typescript.transpileModule(source, { compilerOptions: {
  module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
} }).outputText;

function evaluateAccess(env) {
  const exports = {};
  new Function('exports', 'process', 'require', compiled)(exports, { env }, name => {
    assert.equal(name, 'node:net', 'Admission must not load private database or Auth runtime modules.');
    return { isIP };
  });
  return exports;
}

describe('Native Auth', () => {
  const origin = 'http://localhost:3000';
  const ngrokOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
  const ngrokHost = new URL(ngrokOrigin).host;
  const ngrokSettings = { BETTER_AUTH_URL: ngrokOrigin, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: origin };
  const deployedOrigin = 'https://jambofinance.com';
  const deployedHost = new URL(deployedOrigin).host;
  const deployedSettings = {
    NODE_ENV: 'production', BETTER_AUTH_URL: deployedOrigin,
    JAMBO_LOCAL_AUTH_ENABLED: undefined, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined,
    HOSTNAME: '0.0.0.0', PORT: '3000',
  };
  function load(overrides = {}) {
    return evaluateAccess({ NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin, ...overrides });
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
  function deployedRequest(pathname = '/api/auth/get-session', {
    urlOrigin = 'http://0.0.0.0:3000', method = 'GET', headers = {}, body, signal,
  } = {}) {
    return new Request(urlOrigin + pathname, { method, body, signal, headers: {
      host: deployedHost, 'x-forwarded-host': deployedHost, 'x-forwarded-proto': 'https',
      'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
      ...(method === 'POST' ? { origin: deployedOrigin } : {}), ...headers,
    } });
  }

  test('local Auth requires explicit development opt-in before an origin is returned', () => {
    for (const NODE_ENV of ['production', 'test', undefined]) {
      assert.equal(load({ NODE_ENV }).getLocalAuthenticationOrigin(), undefined);
      assert.equal(load({ NODE_ENV }).isAllowedAuthenticationEndpoint(request()), false);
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
      assert.equal(config.isAuthenticationRequest(request()), false);
    }
    assert.equal(load({ BETTER_AUTH_URL: 'http://localhost:65535' }).getLocalAuthenticationOrigin(), 'http://localhost:65535');
  });

  test('request URL and Host must both match the configured canonical origin', () => {
    const config = load();
    assert.equal(config.isAuthenticationRequest(request()), true);
    for (const urlOrigin of ['http://127.0.0.1:3000', 'http://localhost:3001', 'https://localhost:3000', 'https://example.ngrok-free.dev']) {
      assert.equal(config.isAuthenticationRequest(request(undefined, { urlOrigin, headers: { host: 'localhost:3000' } })), false);
    }
    for (const host of ['', 'localhost', 'localhost:3001', '127.0.0.1:3000', 'example.ngrok-free.dev', 'localhost:3000,evil.test']) {
      assert.equal(config.isAuthenticationRequest(request(undefined, { headers: { host } })), false);
    }
  });

  test('ordinary Next loopback forwarding is accepted across valid IPv4/IPv6 forms', () => {
    const config = load();
    for (const ip of ['127.0.0.1', '127.0.0.2', '127.255.255.255', '::1', '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '127.0.0.1, ::1']) {
      assert.equal(config.isAuthenticationRequest(request(undefined, { headers: {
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
      assert.equal(config.isAuthenticationRequest(request(undefined, { headers: { 'x-forwarded-for': ip } })), false, ip);
    }
  });

  test('proxy origin, port, real-IP and unsupported RFC Forwarded headers fail closed', () => {
    const config = load();
    for (const headers of [
      { 'x-forwarded-host': 'example.ngrok-free.dev' }, { 'x-forwarded-host': 'localhost:3000,evil.test' },
      { 'x-forwarded-proto': 'https' }, { 'x-forwarded-proto': 'http,https' },
      { 'x-forwarded-port': '443' }, { 'x-real-ip': '203.0.113.3' },
      { 'x-real-ip': '127.0.0.1,::1' }, { forwarded: 'for=127.0.0.1;host=localhost:3000;proto=http' },
    ]) assert.equal(config.isAuthenticationRequest(request(undefined, { headers })), false);
    assert.equal(config.isAuthenticationRequest(request(undefined, { headers: { 'x-real-ip': '::1' } })), true);
  });

  test('mutations require the exact Origin and reject cross-site Fetch Metadata', () => {
    const config = load();
    assert.equal(config.isAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST' })), true);
    for (const originHeader of ['', 'null', 'https://evil.test', 'http://localhost:3001']) {
      assert.equal(config.isAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST', headers: { origin: originHeader } })), false);
    }
    const noOrigin = request('/api/auth/sign-in/email', { method: 'POST' }); noOrigin.headers.delete('origin');
    assert.equal(config.isAuthenticationRequest(noOrigin), false);
    for (const site of ['same-site', 'cross-site', 'none']) {
      assert.equal(config.isAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST', headers: { 'sec-fetch-site': site } })), false);
    }
    assert.equal(config.isAuthenticationRequest(request('/api/auth/sign-in/email', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } })), true);
  });

  test('email-link GET navigation remains compatible while supplied foreign Origins are rejected', () => {
    const config = load();
    assert.equal(config.isAllowedAuthenticationEndpoint(request('/api/auth/verify-email?token=synthetic', {
      headers: { 'sec-fetch-site': 'cross-site' },
    })), true);
    assert.equal(config.isAuthenticationRequest(request(undefined, { headers: { origin: 'https://evil.test' } })), false);
  });

  test('native exposure is restricted to selected endpoint and method pairs', () => {
    const config = load();
    const getPaths = ['get-session', 'verify-email', 'reset-password/synthetic-token', 'passkey/generate-register-options', 'passkey/generate-authenticate-options'];
    const postPaths = ['sign-up/email', 'sign-in/email', 'sign-out',
      'email-otp/send-verification-otp', 'email-otp/verify-email',
      'request-password-reset', 'reset-password',
      'two-factor/enable', 'two-factor/get-totp-uri', 'two-factor/verify-totp',
      'two-factor/generate-backup-codes', 'two-factor/verify-backup-code',
      'passkey/verify-registration', 'passkey/verify-authentication'];
    for (const pathname of getPaths) {
      assert.equal(config.isAllowedAuthenticationEndpoint(request(`/api/auth/${pathname}`)), true);
      assert.equal(config.isAllowedAuthenticationEndpoint(request(`/api/auth/${pathname}`, { method: 'POST' })), false);
    }
    for (const pathname of postPaths) {
      assert.equal(config.isAllowedAuthenticationEndpoint(request(`/api/auth/${pathname}`, { method: 'POST' })), true);
      assert.equal(config.isAllowedAuthenticationEndpoint(request(`/api/auth/${pathname}`)), false);
    }
    for (const pathname of ['ok', 'admin/list-users', 'change-password', 'request-password-reset/',
      'reset-password/', 'reset-password/synthetic-token/extra',
      'delete-user', 'two-factor/disable', 'two-factor/send-otp', 'revoke-sessions',
      'passkey/delete-passkey', 'sign-up/email/', 'send-verification-email',
      'sign-in/email-otp', 'email-otp/reset-password', 'forget-password/email-otp',
      'email-otp/change-email', 'email-otp/check-verification-otp',
      'email-otp/create-verification-otp', 'email-otp/get-verification-otp']) {
      assert.equal(config.isAllowedAuthenticationEndpoint(request(`/api/auth/${pathname}`, { method: 'POST' })), false, pathname);
    }
    for (const method of ['HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
      assert.equal(config.isAllowedAuthenticationEndpoint(request('/api/auth/get-session', { method })), false);
    }
  });

  test('HTML path recognition is exact and does not expose adjacent preview or application paths', () => {
    const config = load();
    const pages = ['register', 'verify-email', 'sign-in', 'challenge', 'forgot-password', 'reset-password', 'setup-authenticator', 'recovery-codes', 'setup-passkey', 'setup-complete'];
    for (const locale of ['en', 'sw']) for (const page of pages) {
      assert.equal(config.isAuthenticationPagePath(`/${locale}/${page}`), true);
      assert.equal(config.isAuthenticationPagePath(`/${locale}/${page}/`), true);
    }
    for (const pathname of ['/register', '/en', '/en/preview/slideshow', '/en/register/details', '/fr/register',
      '/en/register?x=1', '/en/registering', '/api/auth/sign-up/email']) {
      assert.equal(config.isAuthenticationPagePath(pathname), false, pathname);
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
      assert.equal(closed.admitAuthenticationRequest(ngrokRequest(), 'native'), undefined);
    }
  });

  test('the observed ngrok and Next transport shape admits only the fully selected public host', () => {
    const config = load(ngrokSettings);
    assert.equal(config.isAuthenticationRequest(ngrokRequest()), true);
    assert.equal(config.isAuthenticationRequest(ngrokRequest(undefined, { urlOrigin: ngrokOrigin })), true);
    assert.equal(config.isAuthenticationRequest(ngrokRequest(undefined, { headers: { 'x-forwarded-for': '203.0.113.8' } })), true);
    assert.equal(config.isAuthenticationRequest(ngrokRequest(undefined, { headers: { 'x-real-ip': '2001:db8::8' } })), true);
    for (const urlOrigin of ['http://localhost:3000', 'https://localhost:3001', 'https://127.0.0.1:3000',
      'https://192.168.1.94:3000', 'https://other.ngrok-free.dev']) {
      assert.equal(config.isAuthenticationRequest(ngrokRequest(undefined, { urlOrigin })), false, urlOrigin);
    }
    for (const host of ['localhost:3000', '127.0.0.1:3000', 'other.ngrok-free.dev', ngrokHost + ':443', ngrokHost + ',evil.test']) {
      assert.equal(config.isAuthenticationRequest(ngrokRequest(undefined, { headers: { host } })), false, host);
    }
    // Another origin in the provider family can be selected explicitly, but that
    // never trusts requests to all other hosts in that family.
    assert.equal(load({ ...ngrokSettings, BETTER_AUTH_URL: 'https://other.ngrok-free.dev' })
      .isAuthenticationRequest(ngrokRequest()), false);
  });

  test('ngrok rejects missing or injected forwarding values before the native handler can trust them', () => {
    const config = load(ngrokSettings);
    for (const name of ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-for']) {
      const input = ngrokRequest(); input.headers.delete(name);
      assert.equal(config.isAuthenticationRequest(input), false, name);
    }
    for (const headers of [
      { 'x-forwarded-host': 'other.ngrok-free.dev' }, { 'x-forwarded-host': ngrokHost + ',evil.test' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-proto': 'http, https' }, { 'x-forwarded-proto': 'https,https' },
      { 'x-forwarded-port': '443' }, { 'x-forwarded-port': '3001' }, { 'x-forwarded-port': '3000,443' },
      { 'x-forwarded-for': '127.0.0.1,203.0.113.8' }, { 'x-forwarded-for': '203.0.113.8,' },
      { 'x-forwarded-for': 'unknown' }, { 'x-forwarded-for': '::1%lo0' }, { 'x-forwarded-for': '203.0.113.8:443' },
      { 'x-real-ip': '203.0.113.9' }, { forwarded: 'host=' + ngrokHost + ';proto=https' },
    ]) assert.equal(config.admitAuthenticationRequest(ngrokRequest(undefined, { headers }), 'native'), undefined);
  });

  test('ngrok mutations retain exact Origin and Fetch Metadata checks while email-link navigation works', () => {
    const config = load(ngrokSettings);
    assert.ok(config.admitAuthenticationRequest(ngrokRequest('/api/auth/sign-up/email', { method: 'POST' }), 'native'));
    const missing = ngrokRequest('/api/auth/sign-up/email', { method: 'POST' }); missing.headers.delete('origin');
    assert.equal(config.admitAuthenticationRequest(missing, 'native'), undefined);
    for (const origin of ['', 'null', 'http://localhost:3000', 'https://other.ngrok-free.dev']) {
      assert.equal(config.admitAuthenticationRequest(ngrokRequest('/api/auth/sign-up/email', {
        method: 'POST', headers: { origin },
      }), 'native'), undefined);
    }
    for (const value of ['cross-site', 'same-site', 'none']) {
      assert.equal(config.admitAuthenticationRequest(ngrokRequest('/api/auth/sign-up/email', {
        method: 'POST', headers: { 'sec-fetch-site': value },
      }), 'native'), undefined);
    }
    const emailReturn = config.admitAuthenticationRequest(ngrokRequest('/api/auth/verify-email?token=synthetic&callbackURL=%2Fsw%2Fverify-email', {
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
    const admitted = config.admitAuthenticationRequest(input, 'onboarding');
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
    assert.equal(config.admitAuthenticationRequest(canonical, 'native'), canonical);
    const direct = request();
    assert.equal(load().admitAuthenticationRequest(direct, 'native'), direct);

    for (const [pathname, method, surface] of [
      ['/api/auth/two-factor/disable', 'POST', 'native'], ['/api/auth/sign-up/email', 'GET', 'native'],
      ['/api/onboarding/status', 'POST', 'onboarding'], ['/api/onboarding/unknown', 'POST', 'onboarding'],
      ['/api/auth/get-session', 'GET', 'onboarding'], ['/api/onboarding/status', 'GET', 'native'],
    ]) assert.equal(config.admitAuthenticationRequest(ngrokRequest(pathname, { method }), surface), undefined);
    const rejected = ngrokRequest('/api/auth/sign-up/email', { method: 'POST', body: payload, headers: { origin: 'https://evil.test' } });
    assert.equal(config.admitAuthenticationRequest(rejected, 'native'), undefined);
    assert.equal(rejected.bodyUsed, false);
    assert.equal(await rejected.text(), payload);
  });

  test('configured canonical HTTPS is available independently of runtime mode and local redirect controls', () => {
    for (const NODE_ENV of ['production', 'development', 'test', undefined]) {
      const config = load({ ...deployedSettings, NODE_ENV });
      assert.equal(config.getAuthenticationOrigin(), deployedOrigin);
      assert.equal(config.getLocalAuthenticationOrigin(), undefined);
      assert.equal(config.isAuthenticationRequest(deployedRequest()), true);
    }
    assert.equal(load().getAuthenticationOrigin(), origin);
    assert.equal(load(ngrokSettings).getAuthenticationOrigin(), ngrokOrigin);
  });

  test('deployed origins reject missing settings, HTTP, IPs, wildcards, credentials and noncanonical URLs', () => {
    for (const BETTER_AUTH_URL of [undefined, '', 'http://jambofinance.com', 'https://localhost',
      'https://sub.localhost', 'https://127.0.0.1', 'https://[::1]', 'https://192.168.1.94',
      'https://*.jambofinance.com', 'https://jambofinance.com:443', 'https://jambofinance.com:8443',
      'https://jambofinance.com/', 'https://jambofinance.com/path', 'https://jambofinance.com?next=1',
      'https://jambofinance.com#fragment', 'https://owner:secret@jambofinance.com',
      'https://JamboFinance.com', ' https://jambofinance.com', 'https://jambofinance.com.',
      'https://under_score.example', 'https://-invalid.example']) {
      const config = load({ ...deployedSettings, BETTER_AUTH_URL });
      assert.equal(config.getAuthenticationOrigin(), undefined, String(BETTER_AUTH_URL));
      assert.equal(config.isAuthenticationRequest(deployedRequest()), false, String(BETTER_AUTH_URL));
    }
  });

  test('only canonical public and explicitly configured internal server URL shapes are admitted', () => {
    const config = load(deployedSettings);
    for (const urlOrigin of [deployedOrigin, 'http://0.0.0.0:3000', 'https://0.0.0.0:3000',
      'http://localhost:3000', 'https://localhost:3000']) {
      assert.equal(config.isAuthenticationRequest(deployedRequest(undefined, { urlOrigin })), true, urlOrigin);
    }
    for (const urlOrigin of ['http://jambofinance.com', 'https://www.jambofinance.com',
      'https://evil.test', 'http://evil.test:3000', 'http://jambo-finance-web:3000',
      'http://127.0.0.1:3000', 'http://192.168.1.94:3000', 'http://localhost:3001']) {
      assert.equal(config.isAuthenticationRequest(deployedRequest(undefined, { urlOrigin })), false, urlOrigin);
    }
    const container = load({ ...deployedSettings, HOSTNAME: 'jambo-finance-web', PORT: '3100' });
    assert.equal(container.isAuthenticationRequest(deployedRequest(undefined, { urlOrigin: 'http://jambo-finance-web:3100' })), true);
    assert.equal(container.isAuthenticationRequest(deployedRequest()), false);
    assert.equal(load({ ...deployedSettings, HOSTNAME: '127.0.0.1', PORT: '3100' })
      .isAuthenticationRequest(deployedRequest(undefined, { urlOrigin: 'http://127.0.0.1:3100' })), true);
  });

  test('invalid runtime transport hostname or port fails closed rather than widening accepted URLs', () => {
    for (const overrides of [
      { HOSTNAME: '' }, { HOSTNAME: 'localhost:3000' }, { HOSTNAME: 'owner@localhost' },
      { HOSTNAME: 'localhost/path' }, { HOSTNAME: 'localhost?host=evil.test' }, { HOSTNAME: 'LOCALHOST' },
      { HOSTNAME: '*.example.test' }, { HOSTNAME: 'under_score' }, { HOSTNAME: '-invalid' },
      { PORT: '' }, { PORT: '0' }, { PORT: '03000' }, { PORT: '65536' }, { PORT: '3000/path' },
    ]) {
      const config = load({ ...deployedSettings, ...overrides });
      assert.equal(config.getAuthenticationOrigin(), undefined, JSON.stringify(overrides));
      assert.equal(config.isAuthenticationRequest(deployedRequest()), false, JSON.stringify(overrides));
    }
  });

  test('deployed admission requires every sanitized Nginx forwarding header and one matching client IP', () => {
    const config = load(deployedSettings);
    for (const header of ['host', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-for', 'x-real-ip']) {
      const input = deployedRequest(); input.headers.delete(header);
      assert.equal(config.isAuthenticationRequest(input), false, header);
    }
    for (const headers of [
      { host: 'www.jambofinance.com' }, { host: deployedHost + ':443' }, { host: deployedHost + ',evil.test' },
      { 'x-forwarded-host': 'evil.test' }, { 'x-forwarded-host': deployedHost + ',evil.test' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-proto': 'https,http' },
      { 'x-forwarded-port': '3000' }, { 'x-forwarded-port': '443,3000' },
      { 'x-forwarded-for': '203.0.113.8,127.0.0.1' }, { 'x-forwarded-for': 'unknown' },
      { 'x-forwarded-for': '203.0.113.8:1234' }, { 'x-forwarded-for': '::1%lo0' },
      { 'x-real-ip': '203.0.113.9' }, { 'x-real-ip': '203.0.113.8,127.0.0.1' },
      { forwarded: 'host=' + deployedHost + ';proto=https' }, { forwarded: '' },
      { 'cf-connecting-ip': '203.0.113.9' }, { 'true-client-ip': '203.0.113.9' },
    ]) assert.equal(config.isAuthenticationRequest(deployedRequest(undefined, { headers })), false, JSON.stringify(headers));
    for (const address of ['203.0.113.8', '2001:db8::8', '::ffff:203.0.113.8']) {
      assert.equal(config.isAuthenticationRequest(deployedRequest(undefined, {
        headers: { 'x-forwarded-for': address, 'x-real-ip': address },
      })), true, address);
    }
  });

  test('deployed writes require same-origin browser metadata while verification links allow cross-site navigation', () => {
    const config = load(deployedSettings);
    assert.ok(config.admitAuthenticationRequest(deployedRequest('/api/auth/sign-up/email', { method: 'POST' }), 'native'));
    for (const headers of [
      { origin: '' }, { origin: 'null' }, { origin: 'https://www.jambofinance.com' },
      { origin: 'https://evil.test' }, { origin: origin }, { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' },
    ]) assert.equal(config.admitAuthenticationRequest(deployedRequest('/api/auth/sign-up/email', {
      method: 'POST', headers,
    }), 'native'), undefined, JSON.stringify(headers));
    const noOrigin = deployedRequest('/api/auth/sign-up/email', { method: 'POST' });
    noOrigin.headers.delete('origin');
    assert.equal(config.admitAuthenticationRequest(noOrigin, 'native'), undefined);
    assert.equal(config.isAuthenticationRequest(deployedRequest(undefined, { headers: { origin: 'https://evil.test' } })), false);
    const verification = config.admitAuthenticationRequest(deployedRequest('/api/auth/verify-email?token=synthetic&callbackURL=%2Fsw%2Fverify-email', {
      headers: { 'sec-fetch-site': 'cross-site' },
    }), 'native');
    assert.equal(verification.url, deployedOrigin + '/api/auth/verify-email?token=synthetic&callbackURL=%2Fsw%2Fverify-email');
  });

  test('deployed canonicalization preserves body, cookies and cancellation without consuming rejected input', async () => {
    const config = load(deployedSettings);
    const controller = new AbortController();
    const payload = '{"recoveryCodesVersion":"synthetic-batch"}';
    const input = deployedRequest('/api/onboarding/acknowledge-recovery-codes', {
      method: 'POST', body: payload, signal: controller.signal,
      headers: { cookie: '__Secure-native-session=opaque; challenge=opaque', 'content-type': 'application/json' },
    });
    const admitted = config.admitAuthenticationRequest(input, 'onboarding');
    assert.equal(admitted.url, deployedOrigin + '/api/onboarding/acknowledge-recovery-codes');
    assert.equal(admitted.headers.get('cookie'), input.headers.get('cookie'));
    assert.equal(admitted.method, 'POST');
    assert.equal(admitted.headers.get('content-type'), 'application/json');
    controller.abort();
    assert.equal(admitted.signal.aborted, true);
    assert.equal(await admitted.text(), payload);
    const canonical = deployedRequest(undefined, { urlOrigin: deployedOrigin });
    assert.equal(config.admitAuthenticationRequest(canonical, 'native'), canonical);
    const rejected = deployedRequest('/api/auth/sign-up/email', {
      method: 'POST', body: payload, headers: { 'x-forwarded-host': 'evil.test' },
    });
    assert.equal(config.admitAuthenticationRequest(rejected, 'native'), undefined);
    assert.equal(rejected.bodyUsed, false);
    assert.equal(await rejected.text(), payload);
  });

  test('deployed mode preserves the selected native and onboarding endpoint/method allowlists', () => {
    const config = load(deployedSettings);
    for (const [pathname, method, surface] of [
      ['/api/auth/two-factor/disable', 'POST', 'native'], ['/api/auth/sign-up/email', 'GET', 'native'],
      ['/api/auth/get-session', 'HEAD', 'native'], ['/api/auth/get-session', 'OPTIONS', 'native'],
      ['/api/onboarding/status', 'POST', 'onboarding'], ['/api/onboarding/unknown', 'POST', 'onboarding'],
      ['/api/auth/get-session', 'GET', 'onboarding'], ['/api/onboarding/status', 'GET', 'native'],
    ]) assert.equal(config.admitAuthenticationRequest(deployedRequest(pathname, { method }), surface), undefined);
  });
});

describe('Resource admission', () => {
  const localOrigin = 'http://localhost:3000';
  const profiles = [
    { name: 'localhost', origin: localOrigin, internalOrigin: localOrigin, settings: {}, forwarding: {} },
    {
      name: 'ngrok', origin: 'https://example.ngrok-free.dev', internalOrigin: 'https://localhost:3000',
      settings: { BETTER_AUTH_URL: 'https://example.ngrok-free.dev', JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin },
      forwarding: { 'x-forwarded-proto': 'https', 'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::7' },
    },
    {
      name: 'deployed HTTPS', origin: 'https://jambofinance.com', internalOrigin: 'http://0.0.0.0:3000',
      settings: { NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com',
        JAMBO_LOCAL_AUTH_ENABLED: undefined, HOSTNAME: '0.0.0.0', PORT: '3000' },
      forwarding: { 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7' },
    },
  ];

  function load(settings = {}) {
    const env = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin, ...settings };
    for (const name of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE',
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SES_FROM_ADDRESS', 'ZEPTOMAIL_SEND_TOKEN']) {
      Object.defineProperty(env, name, { get() { return assert.fail(`Resource admission must not read ${name}.`); } });
    }
    return evaluateAccess(env);
  }

  function request(profile, { pathname = '/api/session-policy/status', method = 'GET', headers = {},
    omit = [], urlOrigin = profile.internalOrigin, body, signal } = {}) {
    const host = new URL(profile.origin).host;
    const fields = new Headers({ host, ...(profile.name === 'localhost' ? {} : { 'x-forwarded-host': host }),
      ...profile.forwarding, 'sec-fetch-site': 'same-origin',
      ...(!['GET', 'HEAD'].includes(method) ? { origin: profile.origin } : {}), ...headers });
    for (const name of omit) fields.delete(name);
    return new Request(urlOrigin + pathname, { method, headers: fields, body, signal });
  }

  test('configured localhost, ngrok and HTTPS accept same-origin resource GETs and restore only the public origin', () => {
    for (const profile of profiles) {
      const input = request(profile);
      const admitted = load(profile.settings).validateResourceRequest(input);
      assert.ok(admitted instanceof Request, profile.name);
      assert.equal(admitted.url, profile.origin + '/api/session-policy/status');
      assert.equal(admitted.method, 'GET');
      assert.equal(admitted.headers.get('host'), new URL(profile.origin).host);
      assert.equal(input.url, profile.internalOrigin + '/api/session-policy/status');
      assert.equal(input.bodyUsed, false);
      if (profile.name === 'localhost') assert.equal(admitted, input);
    }
  });

  test('a resource GET without Origin requires explicit same-origin Fetch Metadata', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      assert.ok(config.validateResourceRequest(request(profile)));
      assert.equal(config.validateResourceRequest(request(profile, { omit: ['sec-fetch-site'] })), undefined);
      for (const site of ['same-site', 'cross-site', 'none', '', 'same-origin,cross-site']) {
        assert.equal(config.validateResourceRequest(request(profile, { headers: { 'sec-fetch-site': site } })), undefined, site);
      }
    }
  });

  test('an explicit exact Origin permits a resource GET without Fetch Metadata but never conflicting metadata', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      assert.ok(config.validateResourceRequest(request(profile, {
        headers: { origin: profile.origin }, omit: ['sec-fetch-site'],
      })));
      for (const origin of ['', 'null', profile.origin + '/', 'https://foreign.invalid', profile.origin + ',https://foreign.invalid']) {
        assert.equal(config.validateResourceRequest(request(profile, { headers: { origin } })), undefined, origin);
      }
      assert.equal(config.validateResourceRequest(request(profile, {
        headers: { origin: profile.origin, 'sec-fetch-site': 'cross-site' },
      })), undefined);
    }
  });

  test('every resource mutation requires exact Origin and rejects supplied non-same-origin metadata', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        assert.ok(config.validateResourceRequest(request(profile, { method })), `${profile.name} ${method}`);
        assert.ok(config.validateResourceRequest(request(profile, { method, omit: ['sec-fetch-site'] })));
        assert.equal(config.validateResourceRequest(request(profile, { method, omit: ['origin'] })), undefined);
        for (const origin of ['null', 'https://foreign.invalid', profile.origin + '/']) {
          assert.equal(config.validateResourceRequest(request(profile, { method, headers: { origin } })), undefined);
        }
        for (const site of ['same-site', 'cross-site', 'none', '']) {
          assert.equal(config.validateResourceRequest(request(profile, { method, headers: { 'sec-fetch-site': site } })), undefined);
        }
      }
    }
  });

  test('resource validation leaves method/path selection with the consuming Route Handler', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      for (const pathname of ['/api/session-policy/status', '/api/tax-filing-cases/example/messages', '/arbitrary-resource']) {
        assert.ok(config.validateResourceRequest(request(profile, { pathname })));
      }
      // This helper validates a request; it cannot make these methods public.
      // The concrete session routes separately close HEAD, OPTIONS and DELETE.
      for (const method of ['HEAD', 'OPTIONS', 'DELETE']) {
        assert.ok(config.validateResourceRequest(request(profile, { method, headers: { origin: profile.origin } })));
        assert.equal(config.validateResourceRequest(request(profile, { method, omit: ['origin'] })), undefined);
      }
    }
  });

  test('resource paths never widen the selected native Auth or onboarding endpoints', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      for (const [pathname, method] of [
        ['/api/session-policy/status', 'GET'], ['/api/session-policy/activity', 'POST'],
        ['/api/session-policy/lock', 'POST'], ['/api/tax-filing-cases/example/messages', 'POST'],
      ]) {
        const input = request(profile, { pathname, method });
        assert.ok(config.validateResourceRequest(input));
        assert.equal(config.admitAuthenticationRequest(input, 'native'), undefined);
        assert.equal(config.admitAuthenticationRequest(input, 'onboarding'), undefined);
      }
    }
  });

  test('cross-site email-verification navigation remains allowed by Auth but not by resource validation', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      const input = request(profile, { pathname: '/api/auth/verify-email?token=synthetic&callbackURL=%2Fen%2Fverify-email',
        headers: { 'sec-fetch-site': 'cross-site' } });
      assert.ok(config.admitAuthenticationRequest(input, 'native'));
      assert.equal(config.validateResourceRequest(input), undefined);
    }
  });

  test('proxy normalization preserves cookies, body, URL suffixes and abort propagation', async () => {
    for (const profile of profiles) {
      const abort = new AbortController();
      const payload = JSON.stringify({ signInId: 'synthetic-group', revision: 'synthetic-revision' });
      const input = request(profile, { pathname: '/api/session-policy/activity?caller-check=required', method: 'POST',
        headers: { cookie: 'synthetic-session=opaque', 'content-type': 'application/json' }, body: payload, signal: abort.signal });
      const admitted = load(profile.settings).validateResourceRequest(input);
      assert.ok(admitted instanceof Request);
      assert.equal(admitted.url, profile.origin + '/api/session-policy/activity?caller-check=required');
      assert.equal(admitted.headers.get('cookie'), 'synthetic-session=opaque');
      assert.equal(admitted.headers.get('content-type'), 'application/json');
      assert.equal(admitted.bodyUsed, false, 'Admission must not consume request data.');
      assert.equal(await admitted.text(), payload);
      assert.equal(admitted.signal.aborted, false);
      abort.abort();
      assert.equal(admitted.signal.aborted, true);
      const fragmentInput = request(profile, { pathname: '/api/session-policy/status#invalid-fragment' });
      assert.equal(load(profile.settings).validateResourceRequest(fragmentInput).url,
        profile.origin + '/api/session-policy/status#invalid-fragment',
        'Normalization must retain a fragment for the consuming facade to reject.');
    }
  });

  test('a leading double slash or encoded slash in a resource path can never replace the configured origin', () => {
    for (const profile of profiles.slice(1)) {
      const config = load(profile.settings);
      for (const pathname of [
        '//foreign.invalid/messages?next=%2Fprivate#fragment',
        '///foreign.invalid/messages?next=%2Fprivate#fragment',
        '/%2F%2Fforeign.invalid/messages?next=%2Fprivate#fragment',
        '//%2Fforeign.invalid/messages?next=%2Fprivate#fragment',
      ]) {
        for (const urlOrigin of [profile.internalOrigin, profile.origin]) {
          const input = request(profile, { pathname, urlOrigin });
          const inputUrl = new URL(input.url);
          const admitted = config.validateResourceRequest(input);
          assert.ok(admitted instanceof Request, `${profile.name} ${pathname}`);
          const admittedUrl = new URL(admitted.url);
          assert.equal(admittedUrl.origin, profile.origin, 'A path is never an authority or a replacement origin.');
          assert.equal(admittedUrl.pathname, inputUrl.pathname);
          assert.equal(admittedUrl.search, inputUrl.search);
          assert.equal(admittedUrl.hash, inputUrl.hash);
          assert.equal(admitted.headers.get('host'), new URL(profile.origin).host);
          assert.equal(input.bodyUsed, false);
        }
      }
    }
  });

  test('wrong Host, Origin and forwarding cannot be normalized into trusted requests or consume their input', () => {
    for (const profile of profiles) {
      const config = load(profile.settings);
      for (const headers of [
        { host: 'foreign.invalid' }, { host: new URL(profile.origin).host + ',foreign.invalid' },
        { origin: 'https://foreign.invalid' }, { 'x-forwarded-host': 'foreign.invalid' },
        { 'x-forwarded-proto': 'http,https' }, { 'x-forwarded-port': '9999' },
        { 'x-forwarded-for': '203.0.113.7,198.51.100.7' }, { 'x-real-ip': '198.51.100.8' },
        { forwarded: 'for=203.0.113.7;host=foreign.invalid;proto=https' },
      ]) {
        const input = request(profile, { pathname: '/api/session-policy/activity', method: 'POST', headers, body: 'unread input' });
        assert.equal(config.validateResourceRequest(input), undefined, `${profile.name} ${JSON.stringify(headers)}`);
        assert.equal(input.bodyUsed, false);
      }
      for (const urlOrigin of ['http://foreign.invalid', 'https://foreign.invalid', 'http://localhost:9999']) {
        const input = request(profile, { urlOrigin });
        assert.equal(config.validateResourceRequest(input), undefined);
      }
    }
  });

  test('ngrok and deployed proxy requirements reject missing, contradictory and injected forwarding values', () => {
    for (const profile of profiles.slice(1)) {
      const config = load(profile.settings);
      for (const name of ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-for',
        ...(profile.name === 'deployed HTTPS' ? ['x-real-ip'] : [])]) {
        assert.equal(config.validateResourceRequest(request(profile, { omit: [name] })), undefined, `${profile.name} ${name}`);
      }
      for (const ip of ['', 'unknown', '203.0.113.7:3000', '2001:db8::7%lo0', '127.0.0.1,203.0.113.7']) {
        assert.equal(config.validateResourceRequest(request(profile, { headers: { 'x-forwarded-for': ip } })), undefined, ip);
      }
    }
    const deployed = profiles[2];
    for (const name of ['cf-connecting-ip', 'true-client-ip']) {
      assert.equal(load(deployed.settings).validateResourceRequest(request(deployed, { headers: { [name]: '203.0.113.7' } })), undefined);
    }
  });

  test('unconfigured, disabled or malformed instances reject resources before touching private settings', () => {
    for (const [settings, profile] of [
      [{ BETTER_AUTH_URL: undefined }, profiles[0]], [{ BETTER_AUTH_URL: '' }, profiles[0]],
      [{ BETTER_AUTH_URL: 'http://192.168.1.94:3000' }, profiles[0]],
      [{ BETTER_AUTH_URL: localOrigin + '/' }, profiles[0]], [{ JAMBO_LOCAL_AUTH_ENABLED: 'false' }, profiles[0]],
      [{ NODE_ENV: 'production' }, profiles[0]],
      [{ ...profiles[1].settings, JAMBO_LOCAL_AUTH_ENABLED: 'false' }, profiles[1]],
      [{ ...profiles[1].settings, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }, profiles[1]],
      [{ ...profiles[2].settings, PORT: 'not-a-port' }, profiles[2]],
      [{ ...profiles[2].settings, HOSTNAME: 'host,path' }, profiles[2]],
    ]) {
      assert.equal(load(settings).validateResourceRequest(request(profile)), undefined);
    }
  });

  test('configured canonical HTTPS resources work without a development flag in either runtime mode', () => {
    for (const NODE_ENV of ['development', 'production']) {
      const origin = 'https://development.jambofinance.com';
      const profile = { ...profiles[2], origin, settings: { ...profiles[2].settings, NODE_ENV, BETTER_AUTH_URL: origin } };
      const config = load(profile.settings);
      assert.equal(config.getAuthenticationOrigin(), origin);
      const admitted = config.validateResourceRequest(request(profile));
      assert.ok(admitted instanceof Request);
      assert.equal(admitted.url, origin + '/api/session-policy/status');
      const canonicalInput = request(profile, { urlOrigin: origin });
      assert.equal(config.validateResourceRequest(canonicalInput), canonicalInput);
    }
  });
});
