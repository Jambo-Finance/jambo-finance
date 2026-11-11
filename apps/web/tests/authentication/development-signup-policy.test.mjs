import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { Headers, Request } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const [nativeApi, nativeAuth, nativeMemory, nativeCookies] = await Promise.all([
  import(requireApp.resolve('better-auth/api')),
  import(requireApp.resolve('better-auth/minimal')),
  import(requireApp.resolve('better-auth/adapters/memory')),
  import(requireApp.resolve('better-auth/cookies/utils')),
]);
const origin = 'http://localhost:3496';
const permittedEmails = ['codex+founder1@placeq.com', 'codex+founder2@placeq.com',
  'codex+user@placeq.com', 'codex+staff@placeq.com'];
const deniedEmails = ['codex@placeq.com', 'codex+anyone@placeq.com', 'codex+staff@other.example',
  'codex+staff@placeq.com.evil.example', 'someonecodex+staff@placeq.com',
  'codex+staff+extra@placeq.com', ' codex+staff@placeq.com', 'codex+staff@placeq.com '];
const malformedBodies = [undefined, null, {}, [], { email: undefined }, { email: null },
  { email: 7 }, { email: ['codex+staff@placeq.com'] }, { email: '' }, { email: 'not-an-email' }];

async function compile(relativePath) {
  return typescript.transpileModule(await readFile(path.join(app, relativePath), 'utf8'), {
    fileName: relativePath,
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
  }).outputText;
}
function evaluate(source, require, process = undefined) {
  const loaded = { exports: {} };
  new Function('exports', 'module', 'require', 'process', source)(loaded.exports, loaded, require, process);
  return loaded.exports;
}
const policySource = await compile('src/server/authentication/development-signup-policy.ts');
const serverSource = await compile('src/server/authentication/server.ts');
const policy = evaluate(policySource, name => {
  if (name === 'server-only') return {};
  assert.equal(name, 'better-auth/api'); return nativeApi;
});

function restricted(error) {
  return error instanceof nativeApi.APIError && error.statusCode === 403
    && error.body.code === 'DEVELOPMENT_SIGNUP_RESTRICTED';
}

// Exercise the saved server hook through the REAL maintained HTTP handler and
// REAL memory adapter. Only the database/framework/application-service edges
// are isolated: no pg, AWS sender, Next request context or network is loaded.
// This proves admission before native account creation/mail callbacks; it is
// not PostgreSQL, SES or full application-authorization acceptance.
async function fixture(authenticationOrigin = origin) {
  const rows = { user: [], account: [], session: [], verification: [] };
  const state = { mailRecipients: [], verificationURLs: [], passwordHashes: 0, userCreations: 0, options: null };
  const background = [];
  const noApplicationTransaction = () => assert.fail('Application transactions are outside this offline policy test.');
  const plugin = id => () => ({ id });
  const dependency = name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return nativeApi;
    if (name === 'better-auth/cookies/utils') return nativeCookies;
    if (name === 'better-auth/minimal') return { betterAuth(options) {
      state.options = options;
      return nativeAuth.betterAuth({ ...options, baseURL: authenticationOrigin,
        secret: 'Synthetic-Offline-Signup-Policy-Secret-Only-74!', logger: { disabled: true } });
    } };
    if (name === 'better-auth/adapters/drizzle') return { drizzleAdapter: () => nativeMemory.memoryAdapter(rows) };
    if (name === 'better-auth/next-js') return { nextCookies: plugin('offline-next-cookie-boundary') };
    if (name === 'next/server') return { after(promise) { background.push(promise); } };
    if (name === '../../database/authentication') return {};
    if (name === '../database') return { getDatabase: () => rows };
    if (name === './authenticator-replacement-plugin') return { authenticatorReplacementPlugin: plugin('offline-replacement-boundary') };
    if (name === './development-signup-policy') return policy;
    // This memory fixture isolates signup admission and retained link behavior;
    // the real OTP transaction/hooks run in the disposable PostgreSQL suite.
    if (name === './email-verification-otp') return {
      createEmailVerificationOTP: plugin('offline-otp-boundary'),
      requireEmailVerificationOTPPurpose() {},
    };
    if (name === './options') return { authenticationOptions: {
      appName: 'Offline signup policy test',
      emailAndPassword: { enabled: true, requireEmailVerification: true },
      emailVerification: { sendOnSignUp: true },
      rateLimit: { enabled: false }, plugins: [],
    } };
    if (name === './transaction-scope') return { createAuthenticationTransactionScope: database => ({
      databaseWithTransactionScope: database, runAuthenticationTransaction: noApplicationTransaction,
    }) };
    if (name === './session-references') return { createSessionReferences: () => ({
      wrapAdapter: adapter => adapter, sessionReferenceTracking: plugin('offline-session-reference-boundary'),
      withPendingSignIn: noApplicationTransaction,
    }) };
    if (name === './authenticator') return { serializeAuthenticatorOperations: () => ({
      guardAuthenticatorOperations: value => value, bindSignInChallenge: async () => undefined,
    }) };
    if (name === './email') return {
      async sendVerificationEmail({ user, url }) {
        state.mailRecipients.push(user.email); state.verificationURLs.push(url);
      },
      async sendPasswordResetEmail() { assert.fail('Signup must not send a password-reset email.'); },
    };
    if (name === './logout') return { confirmLogout: plugin('offline-logout-boundary') };
    if (name === './passkey-credentials') return { guardPasskeyCredentialWrites: value => value };
    if (name === './passkey-operations') return { guardPasskeyOperations: value => value };
    if (name === './password-operations') return { guardPasswordOperations: plugin('offline-password-boundary') };
    if (name === './passkey-user-verification') return { requirePasskeyUserVerificationOptions: plugin('offline-passkey-options-boundary') };
    if (name === './recovery-codes') return { recoveryCodeTracking: plugin('offline-recovery-code-boundary') };
    if (name === './factor-evidence') return { requireRecordedFactorEvidence: nativeApi.createAuthMiddleware(async () => undefined) };
    assert.fail(`Unexpected server dependency: ${name}`);
  };
  const server = evaluate(serverSource, dependency, { env: {
    BETTER_AUTH_SECRET: 'Synthetic-Offline-Signup-Policy-Secret-Only-74!', BETTER_AUTH_URL: authenticationOrigin,
  } });
  const auth = server.getAuthentication();
  assert.equal(server.getAuthentication(), auth);
  const context = await auth.$context;
  const hash = context.password.hash;
  context.password.hash = async password => { state.passwordHashes++; return hash(password); };
  const createUser = context.internalAdapter.createUser;
  context.internalAdapter.createUser = async (...args) => { state.userCreations++; return createUser(...args); };
  return {
    rows, state, context,
    async call(endpoint, body) {
      const response = await auth.handler(new Request(`${authenticationOrigin}/api/auth${endpoint}`, {
        method: 'POST', headers: { origin: authenticationOrigin, host: new URL(authenticationOrigin).host, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }));
      await Promise.all(background.splice(0));
      return { response, data: await response.json() };
    },
  };
}

test('the four complete signup addresses accept mixed case without removing plus aliases', () => {
  for (const email of permittedEmails) {
    assert.doesNotThrow(() => policy.requireDevelopmentSignupEmail('/sign-up/email', { email }));
    assert.doesNotThrow(() => policy.requireDevelopmentSignupEmail('/sign-up/email', { email: email.toUpperCase() }));
  }
});

test('base addresses, other aliases/domains and whitespace cannot expand the exact signup policy', () => {
  for (const email of deniedEmails) {
    assert.throws(() => policy.requireDevelopmentSignupEmail('/sign-up/email', { email }), restricted);
  }
  for (const body of malformedBodies) {
    assert.throws(() => policy.requireDevelopmentSignupEmail('/sign-up/email', body), restricted);
  }
});

test('the signup policy does not restrict sign-in, verification or factor endpoints', () => {
  for (const endpoint of ['/sign-in/email', '/sign-out', '/verify-email', '/two-factor/verify-totp', '/passkey/verify-authentication']) {
    assert.doesNotThrow(() => policy.requireDevelopmentSignupEmail(endpoint, { email: 'ordinary@example.invalid' }));
    assert.doesNotThrow(() => policy.requireDevelopmentSignupEmail(endpoint, undefined));
  }
});

test('the saved server hook lets native registration create only the four normalized test accounts', async () => {
  const f = await fixture();
  assert.equal(typeof f.state.options.hooks.before, 'function');
  for (const email of permittedEmails) {
    const { response, data } = await f.call('/sign-up/email', { name: 'Synthetic test account',
      email: email.toUpperCase(), password: 'Synthetic-Policy-Password-92!', callbackURL: `${origin}/en/verify-email` });
    assert.equal(response.status, 200); assert.equal(data.user.email, email); assert.equal(data.token, null);
  }
  assert.deepEqual(f.rows.user.map(user => user.email).sort(), [...permittedEmails].sort());
  assert.equal(f.rows.account.length, 4); assert.equal(f.rows.session.length, 0);
  assert.equal(f.state.userCreations, 4); assert.equal(f.state.passwordHashes, 4);
  assert.deepEqual(f.state.mailRecipients.sort(), [...permittedEmails].sort());
  assert(f.rows.user.every(user => !Object.hasOwn(user, 'role')));
});

test('native signup rejection happens before password hashing, account creation or verification delivery', async () => {
  const f = await fixture();
  for (const email of deniedEmails) {
    const { response, data } = await f.call('/sign-up/email', {
      name: 'Rejected synthetic account', email, password: 'Synthetic-Policy-Password-92!',
    });
    assert.equal(response.status, 403); assert.equal(data.code, 'DEVELOPMENT_SIGNUP_RESTRICTED');
  }
  assert.equal(f.state.passwordHashes, 0); assert.equal(f.state.userCreations, 0);
  assert.deepEqual(f.state.mailRecipients, []);
  assert(Object.values(f.rows).every(records => records.length === 0));
});

test('missing and malformed native signup email never creates accounts or sends verification', async () => {
  const f = await fixture();
  for (const body of malformedBodies) {
    const { response } = await f.call('/sign-up/email', {
      name: 'Rejected synthetic account', password: 'Synthetic-Policy-Password-92!', ...(body ?? {}),
    });
    assert(response.status >= 400 && response.status < 500);
  }
  assert.equal(f.state.passwordHashes, 0); assert.equal(f.state.userCreations, 0);
  assert.deepEqual(f.state.mailRecipients, []);
  assert(Object.values(f.rows).every(records => records.length === 0));
});

test('the installed before hook still blocks remembered devices and clears the sign-in trust cookie', async () => {
  const f = await fixture();
  const before = f.state.options.hooks.before;
  await assert.rejects(before({ path: '/two-factor/verify-totp', body: { trustDevice: true }, context: f.context }),
    error => error.statusCode === 400 && error.body.code === 'DEVICE_TRUST_NOT_ALLOWED');
  const trustedCookie = f.context.createAuthCookie('trust_device');
  const headers = new Headers({ cookie: `${trustedCookie.name}=synthetic-device; unrelated=preserved` });
  const changed = await before({ path: '/sign-in/email', body: { email: 'ordinary@example.invalid' }, headers, context: f.context });
  assert.equal(changed.context.headers.get('cookie'), `${trustedCookie.name}=; unrelated=preserved`);
  assert.equal(headers.get('cookie'), `${trustedCookie.name}=synthetic-device; unrelated=preserved`);
  assert.equal(f.state.userCreations, 0); assert.deepEqual(f.state.mailRecipients, []);
});

test('native verification mail keeps the configured HTTPS origin and localized return path', async () => {
  const canonicalOrigin = 'https://auth-origin.example.invalid';
  const callbackURL = `${canonicalOrigin}/sw/verify-email?onboarding=sign-in`;
  const f = await fixture(canonicalOrigin);
  const { response } = await f.call('/sign-up/email', { name: 'Synthetic origin test account',
    email: permittedEmails[2], password: 'Synthetic-Policy-Password-92!', callbackURL });
  assert.equal(response.status, 200);
  assert.equal(f.state.verificationURLs.length, 1);
  const captured = f.state.verificationURLs.pop();
  // Check only safe URL components. Never include the verification token in
  // assertion diagnostics, stdout or a saved artifact.
  assert.equal(URL.canParse(captured), true);
  const verification = new URL(captured);
  assert.equal(verification.origin, canonicalOrigin);
  assert.equal(verification.pathname, '/api/auth/verify-email');
  assert.equal(verification.searchParams.get('callbackURL'), callbackURL);
  assert.equal(Boolean(verification.searchParams.get('token')), true);
  assert.equal(f.state.mailRecipients.length, 1);
});
