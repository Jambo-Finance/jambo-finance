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
const sources = await Promise.all([
  'src/configuration/local-authentication.ts',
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
    if (name === '@/configuration/local-authentication') return boundary;
    if (name === 'better-auth/next-js') return { toNextJsHandler(auth) {
      assert.equal(auth, authentication);
      const handler = async request => {
        state.nativeRequests.push(request);
        return new Response('native-handler', { headers: { 'Set-Cookie': 'synthetic=opaque; HttpOnly; SameSite=Lax' } });
      };
      return { GET: handler, POST: handler };
    } };
    if (name === '@/server-adapters/authentication/server') {
      state.runtimeImports++;
      return { getAuthentication() { state.factories++; return authentication; } };
    }
    if (name === '@/server-adapters/authentication/onboarding-http') {
      state.runtimeImports++;
      return { async handleOnboardingRequest(request, options) {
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

test('production routes stay closed with local opt-in true and never import Auth runtime', async () => {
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
