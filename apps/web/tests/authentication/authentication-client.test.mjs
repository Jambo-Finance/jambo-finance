import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

// Compile the saved browser seam in memory. Maintained-client imports are
// replaced only here; these tests make no network, cookie, database or device
// requests. Full type checking separately checks the installed native APIs.
const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const typescript = require('typescript');
const { Response, DOMException } = globalThis;
const source = await readFile(path.join(app, 'src/features/authentication/authentication-client.ts'), 'utf8');
const compiled = typescript.transpileModule(source, {
  fileName: 'authentication-client.ts', reportDiagnostics: true,
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
});
assert.equal(compiled.diagnostics.filter((item) => item.category === typescript.DiagnosticCategory.Error).length, 0);
const contract = { exports: {} };
new Function('module', 'exports', typescript.transpileModule(await readFile(path.join(app,
  'src/features/authentication/passkey-enrollment-contract.ts'), 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText)(contract, contract.exports);

function fixture() {
  const configurations = [];
  const calls = [];
  let handler = async () => ({ data: { accepted: true }, error: null });
  const imported = {
    './passkey-enrollment-contract': contract.exports,
    'better-auth/react': {
      createAuthClient(configuration) {
        configurations.push(configuration);
        const call = (operation) => async (...args) => {
          calls.push({ operation, args });
          return handler(operation, args, configuration);
        };
        return {
          signUp: { email: call('signUp.email') },
          sendVerificationEmail: call('sendVerificationEmail'),
          emailOtp: { sendVerificationOtp: call('emailOtp.sendVerificationOtp'), verifyEmail: call('emailOtp.verifyEmail') },
          signIn: { email: call('signIn.email'), passkey: call('signIn.passkey') },
          twoFactor: {
            verifyTotp: call('twoFactor.verifyTotp'), verifyBackupCode: call('twoFactor.verifyBackupCode'),
            enable: call('twoFactor.enable'), getTotpUri: call('twoFactor.getTotpUri'),
            generateBackupCodes: call('twoFactor.generateBackupCodes'),
          },
          passkey: { addPasskey: call('passkey.addPasskey') },
          signOut: call('signOut'),
        };
      },
    },
    'better-auth/client/plugins': { twoFactorClient: () => ({ id: 'two-factor' }), emailOTPClient: () => ({ id: 'email-otp' }) },
    '@better-auth/passkey/client': { passkeyClient: () => ({ id: 'passkey' }) },
  };
  const loaded = { exports: {} };
  new Function('exports', 'module', 'require', compiled.outputText)(loaded.exports, loaded, (specifier) => {
    assert.ok(Object.hasOwn(imported, specifier), `Unexpected runtime dependency: ${specifier}`);
    return imported[specifier];
  });
  return { ...loaded.exports, configurations, calls, setHandler(value) { handler = value; } };
}

test('Retry-After delta seconds preserve zero and ignore malformed/unsafe numbers', () => {
  const { parseAuthenticationRetryAfter: parse } = fixture();
  assert.equal(parse(' 12 '), 12);
  assert.equal(parse('0'), 0);
  for (const value of [null, '', '-1', '+4', '1.5', 'NaN', '9007199254740992']) assert.equal(parse(value), undefined);
});

test('Retry-After HTTP dates round up to seconds and do not create a negative cooldown', () => {
  const { parseAuthenticationRetryAfter: parse } = fixture();
  const now = Date.parse('Sat, 07 Nov 2026 12:00:00 GMT') + 200;
  assert.equal(parse('Sat, 07 Nov 2026 12:00:04 GMT', now), 4);
  assert.equal(parse('Sat, 07 Nov 2026 11:59:59 GMT', now), 0);
  assert.equal(parse('tomorrow', now), undefined);
});

test('factory accepts canonical HTTPS origins and exact HTTP development loopback origins', () => {
  const f = fixture();
  for (const origin of ['https://example.invalid', 'https://example.invalid:8443', 'http://localhost:3000', 'http://127.0.0.1:3000']) {
    assert.equal(typeof f.createAuthenticationClient(origin).signIn, 'function');
  }
  assert.equal(f.configurations.length, 0, 'creating the seam does not start a maintained operation');
});

test('factory rejects paths, credentials, alternate HTTP hosts and noncanonical origins before an operation', () => {
  const f = fixture();
  for (const origin of [
    'http://example.invalid', 'http://localhost.example.invalid', 'http://192.168.1.10:3000',
    'https://user:secret@example.invalid', 'https://example.invalid/path',
    'https://example.invalid?token=secret', 'https://example.invalid#fragment',
    'https://example.invalid/', ' https://example.invalid', '//example.invalid', 'file:///private/example',
  ]) assert.throws(() => f.createAuthenticationClient(origin), /^Error: INVALID_AUTHENTICATION_ORIGIN$/);
  assert.equal(f.configurations.length, 0);
});

test('all operations use maintained methods and native cookie handling; code verification refuses device trust', async () => {
  const f = fixture();
  const client = f.createAuthenticationClient('http://localhost:3000');
  const registration = { name: 'Synthetic example', email: 'fixture@example.invalid', password: 'transient-password', callbackURL: 'http://localhost:3000/en/verify-email' };
  const resend = { email: registration.email };
  const credentials = { email: registration.email, password: registration.password };
  const cases = [
    [() => client.signUp(registration), 'signUp.email', [registration, { headers: { 'x-jambo-finance-locale': 'en' } }]],
    [() => client.resendVerification(resend), 'emailOtp.sendVerificationOtp', [{ ...resend, type: 'email-verification' }, { headers: { 'x-jambo-finance-locale': 'en' } }]],
    [() => client.verifyEmail({ email: registration.email, otp: '123456' }), 'emailOtp.verifyEmail', [{ email: registration.email, otp: '123456' }, { headers: { 'x-jambo-finance-locale': 'en' } }]],
    [() => client.signIn(credentials), 'signIn.email', [credentials]],
    [() => client.verifyTotp('123456'), 'twoFactor.verifyTotp', [{ code: '123456', trustDevice: false }]],
    [() => client.verifyRecoveryCode('synthetic-code'), 'twoFactor.verifyBackupCode', [{ code: 'synthetic-code', trustDevice: false }]],
    [() => client.enableAuthenticator('password'), 'twoFactor.enable', [{ password: 'password' }]],
    [() => client.restoreAuthenticator('password'), 'twoFactor.getTotpUri', [{ password: 'password' }]],
    [() => client.regenerateRecoveryCodes('password'), 'twoFactor.generateBackupCodes', [{ password: 'password' }]],
    [() => client.addPasskey('My device'), 'passkey.addPasskey', [{ name: 'My device' }]],
    [() => client.signInWithPasskey({ preferNearbyDevice: true }), 'signIn.passkey', [],
      { 'x-jambo-finance-passkey-device': 'nearby' }],
    [() => client.signInWithPasskey(), 'signIn.passkey', []],
    [() => client.signOut(), 'signOut', []],
  ];
  for (const [run, operation, args, headers] of cases) {
    assert.deepEqual(await run(), { data: { accepted: true } });
    assert.deepEqual(f.calls.at(-1), { operation, args });
    const configuration = f.configurations.at(-1);
    assert.equal(configuration.baseURL, 'http://localhost:3000');
    assert.deepEqual(configuration.plugins.map((plugin) => plugin.id), ['two-factor', 'passkey', 'email-otp']);
    assert.equal(configuration.fetchOptions.credentials, 'include');
    assert.equal(configuration.fetchOptions.cache, 'no-store');
    assert.equal(configuration.fetchOptions.throw, false);
    assert.deepEqual(configuration.fetchOptions.headers, headers);
  }
});

test('settings enrollment headers are isolated to that operation and snapshot the displayed viewer', async () => {
  const f = fixture(), client = f.createAuthenticationClient('https://example.invalid');
  const expected = { userId: 'displayed-account', sessionId: 'displayed-session' };
  let release;
  const held = new Promise(resolve => { release = resolve; });
  f.setHandler(async (_, args) => {
    if (args[0]?.name === 'First device') await held;
    return { data: { accepted: true } };
  });
  const first = client.addPasskey('First device', expected);
  expected.userId = 'changed-account'; expected.sessionId = 'changed-session';
  await client.addPasskey('Second device', { userId: 'other-account', sessionId: 'other-session' });
  await client.addPasskey('Onboarding device');
  await client.signOut();
  release(); await first;
  const headers = contract.exports.passkeyEnrollmentHeaders;
  assert.deepEqual(f.configurations[0].fetchOptions.headers, { [headers.userId]: 'displayed-account', [headers.sessionId]: 'displayed-session' });
  assert.deepEqual(f.configurations[1].fetchOptions.headers, { [headers.userId]: 'other-account', [headers.sessionId]: 'other-session' });
  assert.equal(f.configurations[2].fetchOptions.headers, undefined);
  assert.equal(f.configurations[3].fetchOptions.headers, undefined);
  assert.deepEqual(f.calls[0], { operation: 'passkey.addPasskey', args: [{ name: 'First device' }] }, 'Assertions use global operation headers, not ignored per-call options.');
});

test('verification language is supplied per signup/resend request without recreating the client', async () => {
  const f = fixture();
  const client = f.createAuthenticationClient('https://example.invalid');
  const registration = { name: 'Synthetic', email: 'fixture@example.invalid', password: 'transient-password', callbackURL: 'https://example.invalid/sw/verify-email' };
  await client.signUp(registration, 'sw');
  assert.deepEqual(f.calls.at(-1).args[1], { headers: { 'x-jambo-finance-locale': 'sw' } });
  await client.resendVerification({ email: registration.email, callbackURL: registration.callbackURL }, 'en');
  assert.deepEqual(f.calls.at(-1).args[1], { headers: { 'x-jambo-finance-locale': 'en' } });
  await client.resendVerification({ email: registration.email, callbackURL: registration.callbackURL }, 'unsupported');
  assert.deepEqual(f.calls.at(-1).args[1], { headers: { 'x-jambo-finance-locale': 'en' } });
  await client.verifyEmail({ email: registration.email, otp: '123456' }, 'sw');
  assert.deepEqual(f.calls.at(-1).args[1], { headers: { 'x-jambo-finance-locale': 'sw' } });
  assert.equal(f.calls.filter(call=>call.operation === 'sendVerificationEmail').length, 0);
});

test('email ownership codes use their own failure meanings without changing authenticator/reset semantics', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  assert.equal(map({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 503 } }, 'email-verification'), 'native.emailCodeDeliveryUnavailable');
  assert.equal(map({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 503 } }, 'passkey'), 'native.requestUnconfirmed');
  assert.equal(map({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 429 } }, 'email-verification'), 'native.rateLimited');
  for (const code of ['INVALID_OTP', 'INVALID_CODE']) assert.equal(map({ error: { code, status: 400 } }, 'email-verification'), 'native.emailCodeInvalid');
  for (const code of ['OTP_EXPIRED', 'OTP_HAS_EXPIRED']) assert.equal(map({ error: { code, status: 400 } }, 'email-verification'), 'native.emailCodeExpired');
  for (const code of ['OTP_NOT_FOUND', 'TOO_MANY_ATTEMPTS']) assert.equal(map({ error: { code, status: 400 } }, 'email-verification'), 'native.emailCodeRequired');
  assert.equal(map({ error: { code: 'INVALID_CODE', status: 400 } }, 'challenge'), 'native.codeInvalid');
  assert.equal(map({ error: { code: 'UNKNOWN_ERROR', status: 500 } }, 'email-verification'), 'native.emailCodeUnconfirmed');
  assert.equal(map({ error: { code: 'UNKNOWN_ERROR', status: 500 } }, 'passkey'), 'native.requestUnconfirmed');
});

test('local passkey refusal is neutral without treating a server failure as device incompatibility', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  assert.equal(map({ error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', status: 400 } }, 'passkey'), 'native.passkeyCancelled');
  assert.equal(map({ error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', status: 503 } }, 'passkey'), 'native.requestUnconfirmed');
  assert.equal(map({ error: { code: 'UNKNOWN_ERROR', status: 500 } }, 'passkey'), 'native.requestUnconfirmed');
  assert.equal(map({ error: { code: 'REQUEST_UNCONFIRMED' } }, 'passkey'), 'native.requestUnconfirmed');
});

test('native errors expose only code/status and discard error messages, causes and error-side data', async () => {
  const f = fixture();
  f.setHandler(async () => ({ data: { token: 'never-forward-error-data' }, error: {
    code: 'INVALID_PASSWORD', status: 401, message: 'private message', cause: { secret: 'private cause' }, statusText: 'PRIVATE',
  } }));
  assert.deepEqual(await f.createAuthenticationClient('https://example.invalid').restoreAuthenticator('password'), {
    error: { code: 'INVALID_PASSWORD', status: 401 },
  });
});

test('the client-level observer captures a rate limit on the passkey options request', async () => {
  const f = fixture();
  f.setHandler(async (_, __, configuration) => {
    configuration.fetchOptions.onResponse({ response: new Response(null, { status: 429, headers: { 'retry-after': '21' } }) });
    return { data: null, error: { code: 'TOO_MANY_REQUESTS' } };
  });
  assert.deepEqual(await f.createAuthenticationClient('https://example.invalid').addPasskey('Synthetic device'), {
    error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 21,
  });
});

test('overlapping operations have independent response observers and cooldowns', async () => {
  const f = fixture();
  let releaseFirst;
  const firstCanFinish = new Promise((resolve) => { releaseFirst = resolve; });
  f.setHandler(async (_, args, configuration) => {
    const first = args[0].email === 'first@example.invalid';
    configuration.fetchOptions.onResponse({ response: new Response(null, { status: 429, headers: { 'retry-after': first ? '19' : '3' } }) });
    if (first) await firstCanFinish;
    return { error: { code: 'TOO_MANY_REQUESTS', status: 429 } };
  });
  const client = f.createAuthenticationClient('https://example.invalid');
  const first = client.signIn({ email: 'first@example.invalid', password: 'synthetic' });
  const second = await client.signIn({ email: 'second@example.invalid', password: 'synthetic' });
  releaseFirst();
  assert.equal((await first).retryAfterSeconds, 19);
  assert.equal(second.retryAfterSeconds, 3);
  assert.notEqual(f.configurations[0].fetchOptions.onResponse, f.configurations[1].fetchOptions.onResponse);
});

test('thrown network errors are unconfirmed and do not expose raw exception material', async () => {
  const f = fixture();
  f.setHandler(async () => { throw new TypeError('private URL, token or native error'); });
  assert.deepEqual(await f.createAuthenticationClient('https://example.invalid').signOut(), { error: { code: 'REQUEST_UNCONFIRMED' } });
});

test('browser abort and unavailable capability names become safe passkey codes', async () => {
  const f = fixture();
  const client = f.createAuthenticationClient('https://example.invalid');
  for (const [name, code] of [['AbortError', 'AUTH_CANCELLED'], ['NotAllowedError', 'AUTH_CANCELLED'], ['NotSupportedError', 'PASSKEY_UNAVAILABLE']]) {
    f.setHandler(async () => { throw new DOMException('private detail', name); });
    assert.deepEqual(await client.signInWithPasskey(), { error: { code } });
  }
});

test('known error meanings survive HTTP status overlap and unknown codes use a generic catalog key', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  assert.equal(map({ error: { code: 'INVALID_CODE', status: 401 } }, 'code'), 'native.codeInvalid');
  assert.equal(map({ error: { code: 'EMAIL_NOT_VERIFIED', status: 403 } }), 'native.emailUnverified');
  assert.equal(map({ error: { code: 'INVALID_PASSWORD', status: 401 } }, 'credentials'), 'native.invalidCredentials');
  assert.equal(map({ error: { code: 'INVALID_PASSWORD', status: 401 } }, 'password'), 'native.passwordInvalid');
  assert.equal(map({ error: { code: 'RECOVERY_CODES_CHANGED', status: 409 } }), 'native.setupChanged');
  assert.equal(map({ error: { code: 'SESSION_EXPIRED', status: 401 } }), 'native.signInRequired');
  assert.equal(map({ error: { code: 'PASSKEY_NOT_FOUND', status: 401 } }, 'passkey-sign-in'), 'native.passkeyNotRecognized');
  assert.equal(map({ error: { code: 'PASSKEY_NOT_FOUND', status: 401 } }, 'passkey'), 'native.passkeyUnavailable');
  assert.equal(map({ error: { code: 'PASSKEY_NOT_FOUND', status: 404 } }, 'passkey-sign-in'), 'native.passkeyUnavailable');
  assert.equal(map({ error: { code: 'AUTH_CANCELLED', status: 400 } }, 'passkey-sign-in'), 'native.passkeyCancelled');
  assert.equal(map({ error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status: 400 } }), 'native.requestError');
});

test('rejected current passwords use the approved English and Swahili recovery message without changing other operations', async () => {
  const { mapNativeAuthenticationError: map } = fixture();
  const rejected = { error: { code: 'INVALID_PASSWORD', status: 401 } };
  assert.equal(map(rejected, 'password'), 'native.passwordInvalid');
  assert.equal(map(rejected, 'credentials'), 'native.invalidCredentials');
  for (const operation of [undefined, 'code', 'challenge', 'passkey']) {
    assert.equal(map(rejected, operation), 'native.passwordRequired');
  }
  assert.equal(map(rejected, 'logout'), 'native.logoutUnconfirmed');
  assert.equal(map({ error: { code: 'REQUEST_UNCONFIRMED', status: 503 } }, 'password'), 'native.requestUnconfirmed');
  assert.equal(map({ error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status: 503 } }, 'password'), 'native.requestUnconfirmed');

  const { createTranslator } = require('next-intl');
  const expected = {
    en: {
      required: 'Enter your current password to continue.',
      rejected: 'That password was not accepted. Check your current password and try again.',
    },
    sw: {
      required: 'Weka nenosiri lako la sasa ili kuendelea.',
      rejected: 'Nenosiri hilo halikukubaliwa. Angalia nenosiri lako la sasa, kisha ujaribu tena.',
    },
  };
  for (const locale of ['en', 'sw']) {
    const messages = JSON.parse(await readFile(path.join(app, `message-catalogs/authentication/shared/${locale}.json`), 'utf8'));
    const translate = createTranslator({ locale, messages: messages.Onboarding });
    assert.equal(translate(map(rejected, 'password')), expected[locale].rejected);
    assert.equal(translate('native.passwordRequired'), expected[locale].required);
    assert.notEqual(translate(map(rejected, 'password')), translate(map(rejected, 'credentials')));
  }
});

test('logout failure always remains unconfirmed; rate limits and passkey outcomes use bounded keys', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  assert.equal(map({ error: { code: 'LOGOUT_NOT_CONFIRMED', status: 500 } }, 'logout'), 'native.logoutUnconfirmed');
  assert.equal(map({ error: { code: 'TOO_MANY_REQUESTS', status: 429 } }, 'logout'), 'native.logoutUnconfirmed');
  assert.equal(map({ error: { code: 'NEW_CODE', status: 429 } }), 'native.rateLimited');
  assert.equal(map({ error: { code: 'ERROR_CEREMONY_ABORTED' } }, 'passkey'), 'native.passkeyCancelled');
  assert.equal(map({ error: { code: 'PASSKEY_UNAVAILABLE' } }, 'passkey'), 'native.passkeyUnavailable');
  assert.equal(map({ error: { code: 'PASSKEY_ALREADY_REGISTERED' } }, 'passkey'), 'native.passkeyDuplicate');
  assert.equal(map({ error: { code: 'REQUEST_UNCONFIRMED' } }), 'native.requestUnconfirmed');
});

test('an exhausted challenge takes precedence over temporary throttling, including HTTP429', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  for (const status of [400, 429]) {
    assert.equal(map({ error: { code: 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', status } }, 'challenge'), 'native.challengeEnded');
    assert.equal(map({ error: { code: 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', status } }, 'logout'), 'native.logoutUnconfirmed');
  }
  for (const code of ['TOO_MANY_REQUESTS', 'ACCOUNT_TEMPORARILY_LOCKED', 'UNKNOWN_HTTP_LIMIT']) {
    assert.equal(map({ error: { code, status: 429 } }, 'challenge'), 'native.rateLimited');
  }
});

test('missing attempts do not claim expiry and use recovery appropriate to their operation', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  for (const code of ['INVALID_TWO_FACTOR_COOKIE', 'TWO_FACTOR_COOKIE_NOT_FOUND', 'CHALLENGE_NOT_FOUND']) {
    const result = { error: { code, status: 400 } };
    assert.equal(map(result, 'challenge'), 'native.signInAttemptUnavailable');
    assert.equal(map(result, 'passkey'), 'native.passkeyRequestUnconfirmed');
    for (const operation of ['code', 'password', 'credentials', undefined]) {
      assert.equal(map(result, operation), 'native.requestUnconfirmed');
    }
    assert.equal(map(result, 'logout'), 'native.logoutUnconfirmed');
  }
  const expired = { error: { code: 'OTP_HAS_EXPIRED', status: 400 } };
  assert.equal(map(expired, 'challenge'), 'native.codeExpired');
  assert.equal(map(expired, 'passkey'), 'native.passkeyRequestUnconfirmed');
  assert.equal(map(expired, 'code'), 'native.requestUnconfirmed');
  assert.equal(map(expired), 'native.requestUnconfirmed');
});

test('unsupported or missing passkeys keep the neutral passkey key and other native meanings remain stable', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  for (const code of ['PASSKEY_UNAVAILABLE', 'PASSKEY_NOT_FOUND', 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT',
    'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT', 'ERROR_AUTHENTICATOR_NO_SUPPORTED_PUBKEYCREDPARAMS_ALG']) {
    assert.equal(map({ error: { code } }, 'passkey'), 'native.passkeyUnavailable');
  }
  for (const code of ['AUTHENTICATION_FAILED', 'FAILED_TO_VERIFY_REGISTRATION']) {
    assert.equal(map({ error: { code, status: 400 } }, 'passkey'), 'native.passkeyRequestUnconfirmed');
  }
  assert.equal(map({ error: { code: 'AUTHENTICATION_FAILED', status: 400 } }, 'credentials'), 'native.invalidCredentials');
  const unchanged = {
    'native.invalidCredentials': ['INVALID_EMAIL_OR_PASSWORD', 'USER_NOT_FOUND', 'AUTHENTICATION_FAILED'],
    'native.codeInvalid': ['INVALID_CODE', 'INVALID_BACKUP_CODE'],
    'native.signInRequired': ['UNAUTHORIZED', 'SESSION_EXPIRED', 'SESSION_REQUIRED', 'FRESH_SIGN_IN_REQUIRED'],
    'native.setupChanged': ['AUTHENTICATOR_STATE_CHANGED', 'AUTHENTICATOR_SESSION_CHANGED', 'RECOVERY_CODES_CHANGED', 'TOTP_ALREADY_ENABLED', 'TOTP_NOT_ENABLED'],
    'native.passkeyCancelled': ['AUTH_CANCELLED', 'REGISTRATION_CANCELLED', 'ERROR_CEREMONY_ABORTED'],
    'native.passkeyDuplicate': ['PASSKEY_ALREADY_REGISTERED', 'PREVIOUSLY_REGISTERED', 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED'],
    'native.requestUnconfirmed': ['REQUEST_UNCONFIRMED', 'LOGOUT_NOT_CONFIRMED', 'RECOVERY_CODES_NOT_SAVED', 'AUTHENTICATOR_VERIFICATION_NOT_SAVED', 'PASSKEY_REGISTRATION_NOT_SAVED'],
    'native.unavailable': ['UNAVAILABLE'],
  };
  for (const [message, codes] of Object.entries(unchanged)) {
    for (const code of codes) {
      for (const status of [undefined, 500, 503, 599]) {
        assert.equal(map({ error: { code, status } }, 'challenge'), message, `${code}:${status}`);
      }
    }
  }
});

test('otherwise unknown server5xx remain unconfirmed while unknown4xx and statusless behavior is preserved', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  for (const operation of [undefined, 'credentials', 'password', 'code', 'challenge', 'passkey', 'logout']) {
    for (let status = 500; status <= 599; status++) {
      assert.equal(map({ error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status } }, operation),
        operation === 'logout' ? 'native.logoutUnconfirmed' : 'native.requestUnconfirmed', `${operation}:${status}`);
    }
    for (const status of [undefined, 100, 200, 399, 501.5, 600]) {
      assert.equal(map({ error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status } }, operation),
        operation === 'logout' ? 'native.logoutUnconfirmed' : 'native.requestError', `${operation}:${status}`);
    }
    for (let status = 400; status <= 499; status++) {
      assert.equal(map({ error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status } }, operation),
        operation === 'logout' ? 'native.logoutUnconfirmed' : status === 429 ? 'native.rateLimited' : 'native.requestError');
    }
  }
});

test('known native causes take precedence over an overlapping server failure status', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  const cases = [
    ['TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', 'challenge', 'native.challengeEnded'],
    ['TOO_MANY_REQUESTS', 'challenge', 'native.rateLimited'],
    ['ACCOUNT_TEMPORARILY_LOCKED', 'challenge', 'native.rateLimited'],
    ['EMAIL_NOT_VERIFIED', 'credentials', 'native.emailUnverified'],
    ['INVALID_PASSWORD', 'credentials', 'native.invalidCredentials'],
    ['INVALID_PASSWORD', 'password', 'native.passwordInvalid'],
    ['INVALID_TWO_FACTOR_COOKIE', 'challenge', 'native.signInAttemptUnavailable'],
    ['TWO_FACTOR_COOKIE_NOT_FOUND', 'challenge', 'native.signInAttemptUnavailable'],
    ['CHALLENGE_NOT_FOUND', 'passkey', 'native.passkeyRequestUnconfirmed'],
    ['OTP_HAS_EXPIRED', 'challenge', 'native.codeExpired'],
    ['PASSKEY_UNAVAILABLE', 'passkey', 'native.passkeyUnavailable'],
    ['PASSKEY_NOT_FOUND', 'passkey', 'native.passkeyUnavailable'],
  ];
  for (const status of [500, 503, 599]) {
    for (const [code, operation, message] of cases) {
      assert.equal(map({ error: { code, status } }, operation), message, `${code}:${status}`);
      assert.equal(map({ error: { code, status } }, 'logout'), 'native.logoutUnconfirmed');
    }
  }
});

test('named503 errors remain safely normalized and select uncertainty without exposing native detail', async () => {
  const f = fixture();
  const client = f.createAuthenticationClient('https://example.invalid');
  for (const hasOwnStatus of [false, true]) {
    f.setHandler(async (_, __, configuration) => {
      configuration.fetchOptions.onResponse({ response: new Response(null, { status: 503 }) });
      return { data: { token: 'PRIVATE_SUCCESS_DATA' }, error: {
        code: 'NEW_UNKNOWN_NATIVE_CODE', ...(hasOwnStatus ? { status: 503 } : {}),
        message: 'PRIVATE_MESSAGE', cause: { secret: 'PRIVATE_CAUSE' },
      } };
    });
    for (const run of [() => client.signUp({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', callbackURL: 'https://example.invalid' }),
      () => client.signIn({ email: 'fixture@example.invalid', password: 'synthetic' })]) {
      const result = await run();
      assert.deepEqual(result, { error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status: 503 } });
      assert.equal(f.mapNativeAuthenticationError(result, 'credentials'), 'native.requestUnconfirmed');
      assert(!JSON.stringify(result).includes('PRIVATE_'));
    }
  }
});

test('restricted signup selects a localized message without exposing server detail or the demo address list', async () => {
  const f = fixture();
  f.setHandler(async () => ({ error: { code: 'DEVELOPMENT_SIGNUP_RESTRICTED', status: 403,
    message: 'Private diagnostic with an address list that must not appear in the UI.' } }));
  const result = await f.createAuthenticationClient('https://jambofinance.com').signUp({
    name: 'Fixture', email: 'unapproved@example.invalid', password: 'synthetic-password',
    callbackURL: 'https://jambofinance.com/en/verify-email?onboarding=sign-in',
  });
  assert.deepEqual(result, { error: { code: 'DEVELOPMENT_SIGNUP_RESTRICTED', status: 403 } });
  assert.equal(f.mapNativeAuthenticationError(result), 'native.registrationRestricted');
  for (const locale of ['en', 'sw']) {
    const messages = JSON.parse(await readFile(path.join(app, `message-catalogs/authentication/shared/${locale}.json`), 'utf8'));
    assert.equal(typeof messages.Onboarding.native.registrationRestricted, 'string');
    assert(messages.Onboarding.native.registrationRestricted.length > 0);
    assert(!messages.Onboarding.native.registrationRestricted.includes('@'));
  }
});
