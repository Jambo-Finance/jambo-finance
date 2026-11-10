import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const typescript = require('typescript');
const jsxRuntime = require('react/jsx-runtime');
const { Response } = globalThis;

async function compiled(relative) {
  const source = await readFile(path.join(app, relative), 'utf8');
  const output = typescript.transpileModule(source, {
    fileName: relative,
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
      jsx: typescript.JsxEmit.ReactJSX },
  });
  return output.outputText;
}
function evaluate(source, dependencies = {}, window = {}) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', 'window', source)(loaded, loaded.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`);
    return dependencies[name];
  }, window);
  return loaded.exports;
}

const state = evaluate(await compiled('src/features/authentication/password-reset-state.ts'));

test('reset link parser accepts one bounded URL-safe token and rejects absent or ambiguous input', () => {
  for (const token of ['synthetic-reset-token-1', 'AbCd0123_-', 'x'.repeat(512)]) {
    assert.equal(state.readPasswordResetToken({ token }), token);
  }
  for (const input of [{}, { token: '' }, { token: [] }, { token: ['one', 'two'] },
    { token: 'x'.repeat(513) }, { token: 'space here' }, { token: 'slash/token' },
    { token: '%2Fencoded' }, { token: 'a', error: '' }, { token: 'a', error: 'INVALID_TOKEN' },
    { token: 'a', error: ['INVALID_TOKEN', 'INVALID_TOKEN'] }]) {
    assert.equal(state.readPasswordResetToken(input), null);
  }
});

test('dedicated password-reset routes do not capture account setup or neighboring application paths', () => {
  assert.deepEqual(state.passwordResetRoutes, { 'forgot-password': '/forgot-password', 'reset-password': '/reset-password' });
  for (const route of Object.values(state.passwordResetRoutes)) assert.equal(state.isPasswordResetPathname(route), true);
  for (const route of ['/register', '/sign-in', '/setup-authenticator', '/reset-password/other', '/forgot-password-extra']) {
    assert.equal(state.isPasswordResetPathname(route), false);
  }
});

test('email and password validation provides feedback without inventing account existence', () => {
  assert.equal(state.validPasswordResetEmail('codex+fixture@example.invalid'), true);
  for (const value of ['', 'not-an-email', 'a b@example.invalid', 'x'.repeat(255) + '@example.invalid']) {
    assert.equal(state.validPasswordResetEmail(value), false);
  }
  assert.deepEqual(state.validateResetPassword('abcdefgh', 'abcdefgh'), {});
  assert.deepEqual(state.validateResetPassword('x'.repeat(128), 'x'.repeat(128)), {});
  assert.deepEqual(state.validateResetPassword('short', 'short'), { password: 'passwordTooShort' });
  assert.deepEqual(state.validateResetPassword('x'.repeat(129), 'x'.repeat(129)), { password: 'passwordTooLong' });
  assert.deepEqual(state.validateResetPassword('valid-password', 'another-password'), { confirmation: 'passwordMismatch' });
});

test('unusable tokens and uncertain reset outcomes remain distinct; private messages never become UI copy', () => {
  assert.equal(state.passwordResetFailure({ error: { code: 'INVALID_TOKEN', status: 400 } }, 'reset'), 'invalidLink');
  assert.equal(state.passwordResetFailure({ error: { code: 'PASSWORD_TOO_SHORT', status: 400 } }, 'reset'), 'passwordTooShort');
  assert.equal(state.passwordResetFailure({ error: { code: 'PASSWORD_TOO_LONG', status: 400 } }, 'reset'), 'passwordTooLong');
  for (const code of ['PASSWORD_OPERATION_UNAVAILABLE', 'REQUEST_UNCONFIRMED', 'UNKNOWN_PRIVATE_FAILURE']) {
    assert.equal(state.passwordResetFailure({ error: { code, status: 503 } }, 'reset'), 'resetUnconfirmed');
  }
  assert.equal(state.passwordResetFailure({ error: { code: 'REQUEST_UNCONFIRMED' } }, 'request'), 'requestUnconfirmed');
  assert.equal(state.passwordResetFailure({ error: { code: 'RESET_PASSWORD_DISABLED', status: 400 } }, 'request'), 'requestError');
  assert.equal(state.passwordResetFailure({ error: { code: 'TOO_MANY_REQUESTS', status: 429 } }, 'reset'), 'rateLimited');
});

const clientSource = await compiled('src/features/authentication/authentication-client.ts');
const enrollmentContract = evaluate(await compiled('src/features/authentication/passkey-enrollment-contract.ts'), {});
function clientFixture() {
  const calls = [];
  const configurations = [];
  let handler = async () => ({ data: { status: true } });
  const loaded = evaluate(clientSource, {
    './passkey-enrollment-contract': enrollmentContract,
    'better-auth/react': { createAuthClient(configuration) {
      configurations.push(configuration);
      const call = name => async (...args) => {
        calls.push({ name, args });
        return handler(name, args, configuration);
      };
      return { requestPasswordReset: call('requestPasswordReset'), resetPassword: call('resetPassword') };
    } },
    'better-auth/client/plugins': { twoFactorClient: () => ({ id: 'two-factor' }), emailOTPClient: () => ({ id: 'email-otp' }) },
    '@better-auth/passkey/client': { passkeyClient: () => ({ id: 'passkey' }) },
  });
  return { ...loaded, calls, configurations, setHandler(next) { handler = next; } };
}

test('reset methods delegate to the maintained client with exact callback and per-request language', async () => {
  const f = clientFixture();
  const client = f.createPasswordResetClient('https://fixture.example.test');
  const request = { email: 'synthetic@example.invalid', redirectTo: 'https://fixture.example.test/sw/reset-password' };
  assert.deepEqual(await client.requestPasswordReset(request, 'sw'), { data: { status: true } });
  assert.deepEqual(f.calls[0], { name: 'requestPasswordReset', args: [request, { headers: { 'x-jambo-finance-locale': 'sw' } }] });
  const reset = { newPassword: 'transient-new-password', token: 'synthetic-reset-token' };
  assert.deepEqual(await client.resetPassword(reset, 'en'), { data: { status: true } });
  assert.deepEqual(f.calls[1], { name: 'resetPassword', args: [reset, { headers: { 'x-jambo-finance-locale': 'en' } }] });
  for (const configuration of f.configurations) {
    assert.equal(configuration.baseURL, 'https://fixture.example.test');
    assert.equal(configuration.fetchOptions.credentials, 'include');
    assert.equal(configuration.fetchOptions.cache, 'no-store');
    assert.equal(configuration.fetchOptions.throw, false);
  }
});

test('a reset success requires the native acknowledgement and returns no extra response credentials', async () => {
  const f = clientFixture();
  const client = f.createPasswordResetClient('http://localhost:3000');
  for (const data of [undefined, null, {}, { status: false }, { status: 'true' }]) {
    f.setHandler(async () => ({ data }));
    assert.deepEqual(await client.resetPassword({ newPassword: 'transient-password', token: 'synthetic' }),
      { error: { code: 'REQUEST_UNCONFIRMED' } });
  }
  f.setHandler(async () => ({ data: { status: true, token: 'must-not-return', session: { token: 'must-not-return' } } }));
  assert.deepEqual(await client.requestPasswordReset({ email: 'synthetic@example.invalid', redirectTo: 'http://localhost:3000/en/reset-password' }),
    { data: { status: true } });
});

test('native errors, network uncertainty and retry metadata stay safe through the reset client', async () => {
  const f = clientFixture();
  const client = f.createPasswordResetClient('https://fixture.example.test');
  f.setHandler(async (_name, _args, config) => {
    config.fetchOptions.onResponse({ response: new Response(null, { status: 429, headers: { 'Retry-After': '10' } }) });
    return { error: { code: 'TOO_MANY_REQUESTS', status: 429, message: 'private SQL', cause: 'secret' } };
  });
  assert.deepEqual(await client.requestPasswordReset({ email: 'synthetic@example.invalid', redirectTo: 'https://fixture.example.test/en/reset-password' }),
    { error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 10 });
  f.setHandler(async () => { throw new Error('private transport details'); });
  assert.deepEqual(await client.resetPassword({ newPassword: 'transient-password', token: 'synthetic' }),
    { error: { code: 'REQUEST_UNCONFIRMED' } });
});

test('reset cooldown reads the installed native X-Retry-After header and prefers a valid standard header', async () => {
  const f = clientFixture();
  const client = f.createPasswordResetClient('https://fixture.example.test');
  for (const [headers, expected] of [
    [{ 'X-Retry-After': '60' }, 60],
    [{ 'Retry-After': '10', 'X-Retry-After': '60' }, 10],
    [{ 'Retry-After': 'malformed', 'X-Retry-After': '60' }, 60],
  ]) {
    f.setHandler(async (_name, _args, config) => {
      config.fetchOptions.onResponse({ response: new Response(null, { status: 429, headers }) });
      return { error: { message: 'Too many requests.', status: 429 } };
    });
    const result = await client.requestPasswordReset({ email: 'synthetic@example.invalid',
      redirectTo: 'https://fixture.example.test/en/reset-password' });
    assert.equal(result.error.status, 429);
    assert.equal(result.retryAfterSeconds, expected);
    assert.equal(state.passwordResetFailure(result, 'request'), 'rateLimited');
  }
});

const selectorSource = await compiled('src/components/navigation/language-selector.tsx');
function selectorFixture({ preserveSearchParams, search = '?token=synthetic&token=duplicate&error=INVALID_TOKEN', pathname = '/reset-password' } = {}) {
  const calls = [];
  const { LanguageSelector } = evaluate(selectorSource, {
    'react/jsx-runtime': jsxRuntime,
    'next-intl': { hasLocale: (locales, locale) => locales.includes(locale) },
    '@/localization/navigation': { usePathname: () => pathname, useRouter: () => ({ replace(...args) { calls.push(args); } }) },
    '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
  }, { location: { search } });
  const element = LanguageSelector({ currentLocale: 'en', label: 'Language', className: 'existing', preserveSearchParams });
  const select = element.props.children[0];
  return { calls, choose(value) { select.props.onChange({ target: { value } }); } };
}

test('Auth locale switching preserves reset query values and duplicate parameters', () => {
  const f = selectorFixture({ preserveSearchParams: true });
  f.choose('sw');
  assert.deepEqual(f.calls, [['/reset-password?token=synthetic&token=duplicate&error=INVALID_TOKEN', { locale: 'sw', scroll: false }]]);
  const query = new URL('https://fixture.example.test' + f.calls[0][0]).searchParams;
  assert.equal(state.readPasswordResetToken({ token: query.getAll('token'), error: query.getAll('error') }), null);
});

test('other locale selectors retain their default query-free behavior and ignore invalid/same choices', () => {
  const f = selectorFixture({ pathname: '/register' });
  f.choose('en'); f.choose('fr');
  assert.deepEqual(f.calls, []);
  f.choose('sw');
  assert.deepEqual(f.calls, [['/register', { locale: 'sw', scroll: false }]]);
});
