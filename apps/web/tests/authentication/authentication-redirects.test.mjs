import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, format, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const { getPathMatch } = requireApp('next/dist/shared/lib/router/utils/path-match.js');
const { matchHas, prepareDestination } = requireApp('next/dist/shared/lib/router/utils/prepare-destination.js');
const { NextURL } = requireApp('next/dist/server/web/next-url.js');
const { getRelativeURL } = requireApp('next/dist/shared/lib/router/utils/relativize-url.js');
const origin = 'http://localhost:3000';
const pages = ['register', 'verify-email', 'sign-in', 'challenge', 'forgot-password', 'reset-password', 'setup-authenticator',
  'recovery-codes', 'setup-passkey', 'setup-complete'];
const compiled = await Promise.all(['src/configuration/authentication-access.ts', 'next.config.ts']
  .map(async filename => typescript.transpileModule(await readFile(path.join(app, filename), 'utf8'), {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText));

function evaluate(source, env, require) {
  const exports = {};
  new Function('exports', 'process', 'require', '__dirname', source)(exports, { env }, require, app);
  return exports;
}

function loadConfig(overrides = {}) {
  const env = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin, ...overrides };
  for (const name of ['BETTER_AUTH_SECRET', 'DATABASE_URL', 'AWS_PROFILE']) {
    Object.defineProperty(env, name, { get() { return assert.fail(`${name} must not be read by redirect configuration.`); } });
  }
  const boundary = evaluate(compiled[0], env, name => { assert.equal(name, 'node:net'); return { isIP }; });
  return evaluate(compiled[1], env, name => {
    if (name === 'node:path') return path;
    if (name === 'node:net') return { isIP };
    if (name === './src/configuration/authentication-access') return boundary;
    assert.equal(name, 'next-intl/plugin');
    // Only the unrelated next-intl config wrapper is replaced. Matching,
    // destination preparation and NextURL below use the installed Next itself.
    return filename => { assert.equal(filename, './src/localization/request.ts'); return config => config; };
  }).default;
}

function destination(route, pathname, host, query = {}) {
  const params = getPathMatch(route.source, { strict: true })(pathname);
  const headerParams = matchHas({ headers: { host } }, query, route.has, route.missing);
  if (!params || !headerParams) return undefined;
  const { parsedDestination } = prepareDestination({
    appendParamsToQuery: false, destination: route.destination,
    params: { ...params, ...headerParams }, query,
  });
  return format(parsedDestination);
}

test('saved Next config emits no Auth redirects in production even with local opt-in true', () => {
  for (const overrides of [
    { NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { JAMBO_LOCAL_AUTH_ENABLED: 'false' },
    { BETTER_AUTH_URL: 'https://example.ngrok-free.dev' }, { BETTER_AUTH_URL: undefined },
    { NODE_ENV: 'production', BETTER_AUTH_URL: 'https://example.ngrok-free.dev', JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: origin },
  ]) assert.deepEqual(loadConfig(overrides).redirects(), []);
});

test('saved redirect uses the configured port and preserves both locales, all pages and queries', () => {
  for (const BETTER_AUTH_URL of [origin, 'http://localhost:4217']) {
    const routes = loadConfig({ BETTER_AUTH_URL }).redirects();
    assert.equal(routes.length, 1);
    const route = routes[0];
    assert.equal(route.permanent, false);
    const port = new URL(BETTER_AUTH_URL).port;
    for (const locale of ['en', 'sw']) for (const page of pages) for (const host of [`127.0.0.1:${port}`, `[::1]:${port}`]) {
      const result = destination(route, `/${locale}/${page}`, host, { onboarding: 'sign-in', error: 'INVALID_TOKEN' });
      assert.equal(result, `${BETTER_AUTH_URL}/${locale}/${page}?onboarding=sign-in&error=INVALID_TOKEN`);
    }
  }
});

test('redirect matching excludes canonical, wrong-port, public hosts and every native API', () => {
  const [route] = loadConfig().redirects();
  for (const host of ['localhost:3000', 'localhost', '127.0.0.1:3001', '[::1]:3001', '127.0.0.2:3000',
    '192.168.1.94:3000', 'example.ngrok-free.dev', '127.0.0.1:3000,evil.test']) {
    assert.equal(destination(route, '/en/register', host), undefined, host);
  }
  for (const pathname of ['/register', '/en', '/fr/register', '/en/registering', '/en/register/extra',
    '/en/preview/slideshow', '/api/auth/sign-up/email', '/api/auth/verify-email', '/api/onboarding/status']) {
    assert.equal(destination(route, pathname, '127.0.0.1:3000'), undefined, pathname);
  }
});

test('config destination stays absolute where NextURL normalization would make a Proxy redirect relative', () => {
  const [route] = loadConfig().redirects();
  for (const host of ['127.0.0.1:3000', '[::1]:3000']) {
    const received = new NextURL(`http://${host}/en/register`);
    const canonical = new NextURL(origin + '/en/register');
    assert.equal(received.origin, canonical.origin, 'Pinned Next normalizes both loopback aliases.');
    assert.equal(getRelativeURL(canonical, received), '/en/register', 'The Proxy adapter would retain the browser alias.');
    assert.equal(destination(route, '/en/register', host), origin + '/en/register');
  }
});

test('HTTPS mode redirects reachable localhost, loopback aliases and listed LAN IPs using the upstream port', () => {
  for (const upstream of [origin, 'http://localhost:4217']) {
    const canonical = 'https://example.ngrok-free.dev';
    const config = loadConfig({ BETTER_AUTH_URL: canonical, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: upstream });
    const [route] = config.redirects();
    assert.equal(route.permanent, false);
    const port = new URL(upstream).port;
    for (const locale of ['en', 'sw']) for (const page of pages) {
      for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `192.168.1.94:${port}`]) {
        assert.equal(destination(route, `/${locale}/${page}`, host, { onboarding: 'sign-in', error: 'TOKEN_EXPIRED' }),
          `${canonical}/${locale}/${page}?onboarding=sign-in&error=TOKEN_EXPIRED`);
      }
    }
  }
});

test('HTTPS redirects exclude the canonical host, wrong ports, unlisted/public hosts and every API', () => {
  const canonical = 'https://example.ngrok-free.dev';
  const [route] = loadConfig({ BETTER_AUTH_URL: canonical, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: origin }).redirects();
  for (const host of ['example.ngrok-free.dev', 'example.ngrok-free.dev:443', 'localhost', 'localhost:3001',
    '127.0.0.1:3001', '[::1]:3001', '192.168.1.94:3001', '192.168.1.95:3000',
    '203.0.113.10:3000', 'another.ngrok-free.dev', '192.168.1.94:3000,evil.test']) {
    assert.equal(destination(route, '/en/register', host), undefined, host);
  }
  for (const pathname of ['/en', '/sw', '/register', '/fr/register', '/en/register/extra',
    '/api/auth/sign-up/email', '/api/auth/verify-email', '/api/onboarding/status',
    '/api/onboarding/acknowledge-recovery-codes']) {
    assert.equal(destination(route, pathname, '192.168.1.94:3000'), undefined, pathname);
  }
});

test('configured deployed HTTPS never requires local ngrok settings or emits local alias redirects', () => {
  for (const NODE_ENV of ['development', 'production']) {
    const config = loadConfig({ NODE_ENV, BETTER_AUTH_URL: 'https://jambofinance.com',
      JAMBO_LOCAL_AUTH_ENABLED: undefined, JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined });
    assert.deepEqual(config.redirects(), []);
  }
});
