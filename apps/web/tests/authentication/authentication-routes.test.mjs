import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { Request, Response } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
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
const sources = await Promise.all([
  'src/configuration/authentication-access.ts',
  'src/app/api/auth/[...all]/route.ts',
  'src/app/api/onboarding/[...action]/route.ts',
].map(async filename => typescript.transpileModule(await readFile(path.join(app, filename), 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText));

function evaluate(source, env, require) {
  const exports = {};
  new Function('exports', 'process', 'require', source)(exports, { env }, require);
  return exports;
}

// Evaluate the saved route modules, replacing only their external runtime edge.
// An accidental import/factory call is visible without DB, secrets or network.
function loadRoute(kind, overrides = {}) {
  const env = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin, ...overrides };
  for (const name of ['BETTER_AUTH_SECRET', 'DATABASE_URL', 'AWS_PROFILE']) {
    Object.defineProperty(env, name, { get() { return assert.fail(`${name} must not be read by HTTP admission.`); } });
  }
  const boundary = evaluate(sources[0], env, name => { assert.equal(name, 'node:net'); return { isIP }; });
  const state = { runtimeImports: 0, factories: 0, nativeRequests: [], onboardingRequests: [] };
  const authentication = {};
  const routes = evaluate(sources[kind === 'native' ? 1 : 2], env, name => {
    if (name === '@/configuration/authentication-access') return boundary;
    if (name === 'better-auth/next-js') return { toNextJsHandler(auth) {
      assert.equal(auth, authentication);
      const handler = async request => {
        state.nativeRequests.push(request);
        return new Response('native-handler', { headers: { 'Set-Cookie': 'synthetic=opaque; HttpOnly; SameSite=Lax' } });
      };
      return { GET: handler, POST: handler };
    } };
    if (name === '@/server/authentication/server') {
      state.runtimeImports++;
      return { getAuthentication() { state.factories++; return authentication; } };
    }
    if (name === '@/server/authentication/account-setup-handler') {
      state.runtimeImports++;
      return { async handleAccountSetupRequest(request, options) {
        state.onboardingRequests.push({ request, options });
        return new Response('onboarding-handler');
      } };
    }
    assert.fail(`Unexpected route dependency: ${name}`);
  });
  return { routes, state };
}

function request(pathname, method = 'GET', headers = {}) {
  return new Request(origin + pathname, { method, headers: {
    host: 'localhost:3000', ...(method === 'POST' ? { origin } : {}), ...headers,
  } });
}
function ngrokRequest(pathname, method = 'GET', headers = {}, body) {
  return new Request('https://localhost:3000' + pathname, { method, body, headers: {
    host: ngrokHost, 'x-forwarded-host': ngrokHost, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
    ...(method === 'POST' ? { origin: ngrokOrigin } : {}), ...headers,
  } });
}
function deployedRequest(pathname, method = 'GET', headers = {}, body) {
  return new Request('http://0.0.0.0:3000' + pathname, { method, body, headers: {
    host: deployedHost, 'x-forwarded-host': deployedHost, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
    ...(method === 'POST' ? { origin: deployedOrigin } : {}), ...headers,
  } });
}

test('production routes reject unsecured local configuration without importing Auth runtime', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, { NODE_ENV: 'production' });
    for (const method of ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
      const response = await routes[method](request(kind === 'native' ? '/api/auth/sign-up/email' : '/api/onboarding/status', method));
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    }
    assert.equal(state.runtimeImports, 0);
    assert.equal(state.factories, 0);
  }
});

test('missing opt-in and invalid local origins close both route modules before runtime imports', async () => {
  for (const kind of ['native', 'onboarding']) for (const overrides of [
    { JAMBO_LOCAL_AUTH_ENABLED: 'false' }, { BETTER_AUTH_URL: 'https://example.ngrok-free.dev' },
    { BETTER_AUTH_URL: undefined },
  ]) {
    const { routes, state } = loadRoute(kind, overrides);
    assert.equal((await routes.GET(request(kind === 'native' ? '/api/auth/get-session' : '/api/onboarding/status'))).status, 404);
    assert.equal(state.runtimeImports, 0);
  }
});

test('native unknown methods, endpoints and remote request metadata never import the runtime', async () => {
  const { routes, state } = loadRoute('native');
  for (const [method, input] of [
    ['POST', request('/api/auth/two-factor/disable', 'POST')],
    ['GET', request('/api/auth/sign-up/email')],
    ['POST', request('/api/auth/sign-up/email', 'POST', { origin: 'https://evil.test' })],
    ['GET', request('/api/auth/get-session', 'GET', { host: 'example.ngrok-free.dev' })],
    ['GET', request('/api/auth/get-session', 'GET', { 'x-forwarded-for': '127.0.0.1,203.0.113.1' })],
    ...['HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'].map(method => [method, request('/api/auth/get-session', method)]),
  ]) assert.equal((await routes[method](input)).status, 404);
  assert.equal(state.runtimeImports, 0);
  assert.equal(state.factories, 0);
});

test('admitted native requests reach the maintained handler without changing cookies', async () => {
  const { routes, state } = loadRoute('native');
  for (const [method, pathname] of [['GET', '/api/auth/get-session'], ['POST', '/api/auth/sign-up/email']]) {
    const input = request(pathname, method);
    const response = await routes[method](input);
    assert.equal(await response.text(), 'native-handler');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('set-cookie'), 'synthetic=opaque; HttpOnly; SameSite=Lax');
    assert.equal(state.nativeRequests.at(-1), input);
  }
  assert.equal(state.runtimeImports, 2);
  assert.equal(state.factories, 2);
  assert.equal(routes.runtime, 'nodejs');
  assert.equal(routes.dynamic, 'force-dynamic');
});

test('OTP verification uses existing ingress checks while other OTP purposes stay unmounted', async () => {
  for (const settings of [{}, ngrokSettings, deployedSettings]) {
    const { routes, state } = loadRoute('native', settings);
    const makeRequest = settings === deployedSettings ? deployedRequest : settings === ngrokSettings ? ngrokRequest : request;
    for (const pathname of ['send-verification-email', 'sign-in/email-otp', 'email-otp/reset-password',
      'forget-password/email-otp', 'email-otp/change-email', 'email-otp/check-verification-otp',
      'email-otp/create-verification-otp', 'email-otp/get-verification-otp']) {
      assert.equal((await routes.POST(makeRequest(`/api/auth/${pathname}`, 'POST'))).status, 404);
    }
    for (const pathname of ['email-otp/send-verification-otp', 'email-otp/verify-email']) {
      assert.equal((await routes.GET(makeRequest(`/api/auth/${pathname}`))).status, 404);
      assert.equal((await routes.POST(makeRequest(`/api/auth/${pathname}`, 'POST', { origin: 'https://evil.test' }))).status, 404);
    }
    assert.equal(state.runtimeImports, 0, 'Denied OTP paths/methods/origins must not load credentials or connect.');
    for (const pathname of ['email-otp/send-verification-otp', 'email-otp/verify-email']) {
      const response = await routes.POST(makeRequest(`/api/auth/${pathname}`, 'POST'));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    }
    assert.equal(state.runtimeImports, 2);
  }
});

test('onboarding allows only its exact path-method pairs before runtime import', async () => {
  const { routes, state } = loadRoute('onboarding');
  for (const [method, pathname] of [
    ['GET', '/api/onboarding/unknown'], ['POST', '/api/onboarding/status'],
    ['GET', '/api/onboarding/acknowledge-recovery-codes'], ['POST', '/api/onboarding/acknowledge-recovery-codes/'],
  ]) assert.equal((await routes[method](request(pathname, method))).status, 404);
  assert.equal(state.runtimeImports, 0);
  for (const [method, pathname] of [
    ['GET', '/api/onboarding/status'], ['POST', '/api/onboarding/acknowledge-recovery-codes'],
  ]) {
    const input = request(pathname, method);
    assert.equal(await (await routes[method](input)).text(), 'onboarding-handler');
    assert.equal(state.onboardingRequests.at(-1).request, input);
    assert.deepEqual(state.onboardingRequests.at(-1).options, { origin });
  }
  assert.equal(state.runtimeImports, 2);
  assert.equal(state.factories, 0);
});

test('the local ngrok transport shape is not accepted as deployed Nginx ingress', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, { ...ngrokSettings, NODE_ENV: 'production' });
    const pathname = kind === 'native' ? '/api/auth/sign-up/email' : '/api/onboarding/acknowledge-recovery-codes';
    const input = ngrokRequest(pathname, 'POST', {}, 'synthetic-input');
    assert.equal((await routes.POST(input)).status, 404);
    assert.equal(input.bodyUsed, false);
    assert.equal(state.runtimeImports, 0);
    assert.equal(state.factories, 0);
  }
});

test('ngrok route dispatch restores the canonical URL only after admission and preserves bodies and cookies', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, ngrokSettings);
    const pathname = kind === 'native' ? '/api/auth/sign-up/email' : '/api/onboarding/acknowledge-recovery-codes';
    const payload = kind === 'native' ? '{"name":"Synthetic"}' : '{"recoveryCodesVersion":"synthetic-batch"}';
    const input = ngrokRequest(pathname, 'POST', {
      'content-type': 'application/json', cookie: 'native-session=opaque; challenge=opaque', 'sec-fetch-site': 'same-origin',
    }, payload);
    const response = await routes.POST(input);
    const delivered = kind === 'native' ? state.nativeRequests[0] : state.onboardingRequests[0].request;
    assert.equal(delivered.url, ngrokOrigin + pathname);
    assert.equal(delivered.method, 'POST');
    assert.equal(delivered.headers.get('cookie'), 'native-session=opaque; challenge=opaque');
    assert.equal(delivered.headers.get('host'), ngrokHost);
    assert.equal(await delivered.text(), payload);
    assert.equal(input.url, 'https://localhost:3000' + pathname);
    assert.equal(state.runtimeImports, 1);
    if (kind === 'native') {
      assert.equal(response.headers.get('set-cookie'), 'synthetic=opaque; HttpOnly; SameSite=Lax');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    } else assert.deepEqual(state.onboardingRequests[0].options, { origin: ngrokOrigin });
  }
});

test('ngrok route rejection never imports server code or consumes caller input', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, ngrokSettings);
    const pathname = kind === 'native' ? '/api/auth/sign-up/email' : '/api/onboarding/acknowledge-recovery-codes';
    for (const headers of [
      { origin: 'https://other.ngrok-free.dev' }, { host: 'localhost:3000' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-for': '127.0.0.1,2001:db8::8' },
    ]) {
      const input = ngrokRequest(pathname, 'POST', headers, 'synthetic-input');
      assert.equal((await routes.POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
    }
    assert.equal(state.runtimeImports, 0);
    assert.equal(state.factories, 0);
  }
});

test('production HTTPS dispatch uses the canonical instance origin while preserving input and response cookies', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, deployedSettings);
    const pathname = kind === 'native' ? '/api/auth/sign-up/email' : '/api/onboarding/acknowledge-recovery-codes';
    const payload = kind === 'native' ? '{"name":"Synthetic"}' : '{"recoveryCodesVersion":"synthetic-batch"}';
    const input = deployedRequest(pathname, 'POST', {
      'content-type': 'application/json', cookie: '__Secure-native-session=opaque; challenge=opaque',
      'sec-fetch-site': 'same-origin',
    }, payload);
    const response = await routes.POST(input);
    const delivered = kind === 'native' ? state.nativeRequests[0] : state.onboardingRequests[0].request;
    assert.equal(delivered.url, deployedOrigin + pathname);
    assert.equal(delivered.method, 'POST');
    assert.equal(delivered.headers.get('cookie'), '__Secure-native-session=opaque; challenge=opaque');
    assert.equal(delivered.headers.get('host'), deployedHost);
    assert.equal(delivered.headers.get('x-forwarded-for'), '203.0.113.8');
    assert.equal(await delivered.text(), payload);
    assert.equal(input.url, 'http://0.0.0.0:3000' + pathname);
    assert.equal(state.runtimeImports, 1);
    assert.equal(response.status, 200);
    if (kind === 'native') {
      // The transport preserves the native handler's cookie; this mock does not
      // establish the real library's Secure/HttpOnly cookie policy.
      assert.equal(response.headers.get('set-cookie'), 'synthetic=opaque; HttpOnly; SameSite=Lax');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    } else assert.deepEqual(state.onboardingRequests[0].options, { origin: deployedOrigin });
  }
});

test('production malformed or unconfigured instances fail before reading secrets or importing runtimes', async () => {
  for (const kind of ['native', 'onboarding']) for (const overrides of [
    { BETTER_AUTH_URL: undefined }, { BETTER_AUTH_URL: 'http://jambofinance.com' },
    { BETTER_AUTH_URL: 'https://192.168.1.94' }, { BETTER_AUTH_URL: 'https://*.jambofinance.com' },
    { BETTER_AUTH_URL: 'https://jambofinance.com/path' }, { PORT: '3000/path' },
    { HOSTNAME: 'owner@localhost' },
  ]) {
    const { routes, state } = loadRoute(kind, { ...deployedSettings, ...overrides });
    const pathname = kind === 'native' ? '/api/auth/get-session' : '/api/onboarding/status';
    assert.equal((await routes.GET(deployedRequest(pathname))).status, 404, JSON.stringify(overrides));
    assert.equal(state.runtimeImports, 0);
    assert.equal(state.factories, 0);
  }
});

test('production header and CSRF rejection never imports runtimes or consumes a request body', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, deployedSettings);
    const pathname = kind === 'native' ? '/api/auth/sign-up/email' : '/api/onboarding/acknowledge-recovery-codes';
    for (const headers of [
      { host: 'www.jambofinance.com' }, { host: 'localhost:3000' },
      { 'x-forwarded-host': 'evil.test' }, { 'x-forwarded-proto': 'http' },
      { 'x-forwarded-port': '3000' }, { 'x-forwarded-for': '127.0.0.1,203.0.113.8' },
      { 'x-real-ip': '203.0.113.9' }, { origin: 'https://evil.test' },
      { 'sec-fetch-site': 'cross-site' }, { forwarded: 'proto=https' },
    ]) {
      const input = deployedRequest(pathname, 'POST', headers, 'synthetic-input');
      assert.equal((await routes.POST(input)).status, 404, JSON.stringify(headers));
      assert.equal(input.bodyUsed, false);
      assert.equal(await input.text(), 'synthetic-input');
    }
    assert.equal(state.runtimeImports, 0);
    assert.equal(state.factories, 0);
  }
});

test('production verification GET retains tokens and localized callbacks for native validation', async () => {
  const { routes, state } = loadRoute('native', deployedSettings);
  const pathname = '/api/auth/verify-email?token=synthetic&callbackURL=%2Fsw%2Fverify-email%3Fonboarding%3Dsign-in';
  assert.equal((await routes.GET(deployedRequest(pathname, 'GET', { 'sec-fetch-site': 'cross-site' }))).status, 200);
  assert.equal(state.nativeRequests[0].url, deployedOrigin + pathname);
  assert.equal(state.runtimeImports, 1);
});

test('production retains exact operation selection and does not expose adjacent native endpoints', async () => {
  for (const kind of ['native', 'onboarding']) {
    const { routes, state } = loadRoute(kind, deployedSettings);
    const closedPaths = kind === 'native'
      ? [['GET', '/api/auth/sign-up/email'], ['POST', '/api/auth/two-factor/disable'], ['GET', '/api/auth/unknown']]
      : [['GET', '/api/onboarding/unknown'], ['POST', '/api/onboarding/status'], ['GET', '/api/onboarding/acknowledge-recovery-codes']];
    for (const [method, pathname] of closedPaths) {
      assert.equal((await routes[method](deployedRequest(pathname, method))).status, 404);
    }
    for (const method of ['HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal((await routes[method](deployedRequest('/api/auth/get-session', method))).status, 404);
    }
    assert.equal(state.runtimeImports, 0);
    assert.equal(state.factories, 0);
  }
});

test('password reset exposes only its selected methods and the native token callback on each transport', async () => {
  for (const profile of [
    { settings: {}, make: request, origin },
    { settings: ngrokSettings, make: ngrokRequest, origin: ngrokOrigin },
    { settings: deployedSettings, make: deployedRequest, origin: deployedOrigin },
  ]) {
    const { routes, state } = loadRoute('native', profile.settings);
    for (const pathname of ['/api/auth/request-password-reset', '/api/auth/reset-password']) {
      const result = await routes.POST(profile.make(pathname, 'POST'));
      assert.equal(result.status, 200);
      assert.equal(state.nativeRequests.at(-1).url, profile.origin + pathname);
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
    }
    const callback = '/api/auth/reset-password/synthetic-reset-token?callbackURL=%2Fsw%2Freset-password';
    const result = await routes.GET(profile.make(callback, 'GET', { 'sec-fetch-site': 'cross-site' }));
    assert.equal(result.status, 200);
    assert.equal(state.nativeRequests.at(-1).url, profile.origin + callback);
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
    const count = state.runtimeImports;
    for (const [method, pathname] of [
      ['GET', '/api/auth/request-password-reset'], ['GET', '/api/auth/reset-password'],
      ['POST', '/api/auth/reset-password/synthetic-reset-token'],
      ['GET', '/api/auth/reset-password/token/extra'], ['GET', '/api/auth/reset-password/token/'],
      ['GET', '/api/auth/reset-password/%2Ftoken'], ['GET', '/api/auth/reset-password/' + 'x'.repeat(513)],
    ]) assert.equal((await routes[method](profile.make(pathname, method))).status, 404);
    assert.equal(state.runtimeImports, count, 'Unselected reset routes must not import the runtime.');
    assert.equal((await routes.POST(profile.make('/api/auth/request-password-reset', 'POST', {
      origin: 'https://foreign.invalid',
    }))).status, 404);
    assert.equal((await routes.GET(profile.make(callback, 'GET', { origin: 'https://foreign.invalid' }))).status, 404);
    assert.equal(state.runtimeImports, count);
  }
});
