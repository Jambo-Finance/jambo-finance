import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { AbortController, Headers, Request } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = await readFile(path.join(app, 'src/configuration/authentication-access.ts'), 'utf8');
const compiled = typescript.transpileModule(source, { compilerOptions: {
  module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
} }).outputText;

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
  const exports = {};
  const env = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin, ...settings };
  for (const name of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SES_FROM_ADDRESS']) {
    Object.defineProperty(env, name, { get() { return assert.fail(`Resource admission must not read ${name}.`); } });
  }
  new Function('exports', 'process', 'require', compiled)(exports, { env }, name => {
    assert.equal(name, 'node:net', 'Resource admission must not load database or authentication runtime modules.');
    return { isIP };
  });
  return exports;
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
