import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { describe } from 'node:test';
import { fileURLToPath, format, pathToFileURL, URL, URLSearchParams } from 'node:url';
import { BroadcastChannel } from 'node:worker_threads';
import { findCapturedVerificationCode } from '../browser/captured-verification.mjs';
import { createSyntheticSignupPlan, installSyntheticSignupPolicy } from './synthetic-signup-policy.mjs';

// Compile the saved browser seam in memory. Maintained-client imports are
// replaced only here; these tests make no network, cookie, database or device
// requests. Full type checking separately checks the installed native APIs.
const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const typescript = require('typescript');
const { Response, DOMException } = globalThis;
const capability = typescript.transpileModule(await readFile(path.join(app,
  'src/features/authentication/passkey-capability.ts'), 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText;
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
          requestPasswordReset: call('requestPasswordReset'),
          resetPassword: call('resetPassword'),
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
});

test('local passkey refusal is neutral without treating a server failure as device incompatibility', () => {
  const { mapNativeAuthenticationError: map } = fixture();
  assert.equal(map({ error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', status: 400 } }, 'passkey'), 'native.passkeyCancelled');
  assert.equal(map({ error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', status: 503 } }, 'passkey'), 'native.requestUnconfirmed');
  assert.equal(map({ error: { code: 'UNKNOWN_ERROR', status: 500 } }, 'passkey'), 'native.requestUnconfirmed');
  assert.equal(map({ error: { code: 'REQUEST_UNCONFIRMED' } }, 'passkey'), 'native.requestUnconfirmed');
});

describe('Passkey capability', () => {
  const loaded = { exports: {} };
  new Function('module', 'exports', capability)(loaded, loaded.exports);
  const { inspectPasskeyAvailability } = loaded.exports;

  function browser(probe = async () => true) {
    return { isSecureContext: true, PublicKeyCredential: { isUserVerifyingPlatformAuthenticatorAvailable: probe },
      navigator: { credentials: { create() {}, get() {} } } };
  }

  test('absent WebAuthn or insecure origins are unavailable without invoking a native authenticator', async () => {
    let probes = 0;
    const supported = browser(async () => { probes++; return true; });
    for (const environment of [
      { ...supported, isSecureContext: false },
      { ...supported, PublicKeyCredential: undefined },
      { ...supported, navigator: {} },
      { ...supported, navigator: { credentials: { create() {} } } },
    ]) assert.equal(await inspectPasskeyAvailability(environment), 'unsupported');
    assert.equal(probes, 0);
  });

  test('no built-in authenticator is distinct from no WebAuthn; external-key and phone paths remain possible', async () => {
    assert.equal(await inspectPasskeyAvailability(browser(async () => false)), 'no-platform');
    assert.equal(await inspectPasskeyAvailability(browser()), 'available');
  });

  test('older missing probes, rejected probes and SSR are unknown rather than unsupported', async () => {
    assert.equal(await inspectPasskeyAvailability({ ...browser(), PublicKeyCredential: {} }), 'unknown');
    assert.equal(await inspectPasskeyAvailability(browser(async () => { throw new Error('probe refused'); })), 'unknown');
    assert.equal(await inspectPasskeyAvailability(), 'unknown');
  });

  test('the platform probe retains its native receiver', async () => {
    const environment = browser();
    environment.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async function () {
      assert.equal(this, environment.PublicKeyCredential);
      return true;
    };
    assert.equal(await inspectPasskeyAvailability(environment), 'available');
  });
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

describe('Account setup progression', async () => {
  // These are frontend progression/validation checks, not server authorization.
  // Compile the saved pure TypeScript module in memory: no app startup, private
  // settings, generated bundle, database, network or credential operation.
  const source = await readFile(path.join(app, 'src/features/authentication/setup-state.ts'), 'utf8');
  const compiled = typescript.transpileModule(source, {
    fileName: 'setup-state.ts',
    reportDiagnostics: true,
    compilerOptions: {
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
    },
  });
  assert.equal(compiled.diagnostics.filter((item) => item.category === typescript.DiagnosticCategory.Error).length, 0);
  const loaded = { exports: {} };
  const rejectImport = () => { throw new Error('The frontend progression module must remain independent of runtime services.'); };
  new Function('exports', 'module', 'require', compiled.outputText)(loaded.exports, loaded, rejectImport);
  const { initialAccountSetupProgress, advanceAccountSetup, canOpenAccountSetupScreen, validateRegistration } = loaded.exports;

  const email = 'onboarding-fixture@example.invalid';
  const initialBatchId = '8c7b112b-5002-4b80-94e3-1779c8993a91';
  const replacementBatchId = '9f27dbea-cbb1-435d-87db-09e69a9984fd';
  const unrelatedBatchId = '0eab18d5-0499-48f4-8b9a-afb5f1204134';
  function registered() {
    return advanceAccountSetup(initialAccountSetupProgress(), { type: 'registered', email });
  }
  function verifiedEmail() {
    return advanceAccountSetup(registered(), { type: 'email-verified' });
  }
  function verifiedAuthenticator() {
    return advanceAccountSetup(verifiedEmail(), { type: 'authenticator-verified', recoveryVersion: initialBatchId });
  }
  function acknowledged() {
    const progress = verifiedAuthenticator();
    return advanceAccountSetup(progress, { type: 'recovery-acknowledged', version: progress.recoveryVersion });
  }
  function completed(outcome) {
    return advanceAccountSetup(acknowledged(), { type: outcome });
  }
  function values(overrides = {}) {
    return { name: 'Onboarding fixture', email, password: 'fixture-password', confirmPassword: 'fixture-password', ...overrides };
  }
  function blocked(screen, progress) {
    assert.equal(canOpenAccountSetupScreen(screen, progress), false, `${screen} must remain inaccessible at this UI step`);
  }
  function rejectsEvent(progress, event) {
    assert.throws(() => advanceAccountSetup(progress, event), /ONBOARDING_PROGRESS_REQUIRES_PREVIOUS_STEP/);
  }

  test('a fresh frontend flow cannot jump to later screens', () => {
    const progress = initialAccountSetupProgress();
    assert.equal(canOpenAccountSetupScreen('registration', progress), true);
    for (const screen of ['email-verification', 'authenticator-setup', 'recovery-codes', 'passkey-setup', 'setup-complete']) blocked(screen, progress);
  });

  test('premature completion events reject without changing the current frontend progress', () => {
    const progress = Object.freeze(initialAccountSetupProgress());
    for (const event of [
      { type: 'email-verified' }, { type: 'authenticator-verified', recoveryVersion: initialBatchId },
      { type: 'recovery-regenerated', version: replacementBatchId }, { type: 'recovery-acknowledged', version: initialBatchId },
      { type: 'passkey-added' }, { type: 'passkey-skipped' },
    ]) rejectsEvent(progress, event);
    assert.deepEqual(progress, initialAccountSetupProgress());
  });

  test('registration opens email verification and cannot bypass verification or factor setup', () => {
    const progress = registered();
    assert.equal(progress.email, email);
    assert.equal(canOpenAccountSetupScreen('email-verification', progress), true);
    for (const screen of ['authenticator-setup', 'recovery-codes', 'passkey-setup', 'setup-complete']) blocked(screen, progress);
    rejectsEvent(progress, { type: 'authenticator-verified', recoveryVersion: initialBatchId });
  });

  test('email verification opens authenticator setup but cannot finish onboarding by itself', () => {
    const progress = verifiedEmail();
    assert.equal(canOpenAccountSetupScreen('authenticator-setup', progress), true);
    for (const screen of ['recovery-codes', 'passkey-setup', 'setup-complete']) blocked(screen, progress);
    rejectsEvent(progress, { type: 'recovery-acknowledged', version: initialBatchId });
  });

  test('confirmed authenticator still requires acknowledgement of the displayed recovery-code batch', () => {
    const progress = verifiedAuthenticator();
    assert.equal(canOpenAccountSetupScreen('recovery-codes', progress), true);
    blocked('passkey-setup', progress);
    blocked('setup-complete', progress);
    rejectsEvent(progress, { type: 'passkey-skipped' });
    rejectsEvent(progress, { type: 'passkey-added' });
  });

  test('current recovery-code acknowledgement opens the optional passkey choice, not completion', () => {
    const progress = acknowledged();
    assert.equal(canOpenAccountSetupScreen('passkey-setup', progress), true);
    blocked('setup-complete', progress);
  });

  test('the full normal flow can complete after explicitly skipping the optional passkey', () => {
    const progress = completed('passkey-skipped');
    assert.equal(progress.passkey, 'skipped');
    assert.equal(progress.authenticatorVerified, true);
    assert.equal(progress.emailVerified, true);
    assert.equal(progress.acknowledgedVersion, progress.recoveryVersion);
    assert.equal(canOpenAccountSetupScreen('setup-complete', progress), true);
  });

  test('the full normal flow can complete after adding the optional passkey while retaining authenticator progress', () => {
    const progress = completed('passkey-added');
    assert.equal(progress.passkey, 'added');
    assert.equal(progress.authenticatorVerified, true);
    assert.equal(progress.acknowledgedVersion, progress.recoveryVersion);
    assert.equal(canOpenAccountSetupScreen('setup-complete', progress), true);
  });

  test('acknowledgement requires the exact opaque recovery-code batch ID', () => {
    const first = verifiedAuthenticator();
    const next = advanceAccountSetup(first, { type: 'recovery-regenerated', version: replacementBatchId });
    for (const version of [first.recoveryVersion, unrelatedBatchId, replacementBatchId.toUpperCase(), '', undefined, null, 1]) {
      rejectsEvent(next, { type: 'recovery-acknowledged', version });
    }
    assert.equal(next.acknowledgedVersion, null);
    blocked('passkey-setup', next);
    const accepted = advanceAccountSetup(next, { type: 'recovery-acknowledged', version: next.recoveryVersion });
    assert.equal(canOpenAccountSetupScreen('passkey-setup', accepted), true);
  });

  test('authenticator confirmation requires a nonempty opaque string batch ID', () => {
    const progress = Object.freeze(verifiedEmail());
    for (const recoveryVersion of [undefined, null, '', '   ', 0, 1, true, {}, []]) {
      rejectsEvent(progress, { type: 'authenticator-verified', recoveryVersion });
    }
    assert.equal(progress.authenticatorVerified, false);
    assert.equal(progress.recoveryVersion, '');
    const next = advanceAccountSetup(progress, { type: 'authenticator-verified', recoveryVersion: initialBatchId });
    assert.equal(next.recoveryVersion, initialBatchId);
    assert.equal(next.authenticatorVerified, true);
  });

  test('recovery regeneration requires a new nonempty opaque string batch ID', () => {
    const progress = Object.freeze(completed('passkey-added'));
    for (const version of [undefined, null, '', '   ', 0, 1, true, {}, [], initialBatchId]) {
      rejectsEvent(progress, { type: 'recovery-regenerated', version });
    }
    assert.equal(progress.recoveryVersion, initialBatchId);
    assert.equal(progress.acknowledgedVersion, initialBatchId);
    assert.equal(progress.passkey, 'added');
    assert.equal(canOpenAccountSetupScreen('setup-complete', progress), true);
  });

  test('regenerating recovery codes resets acknowledgement and the completion decision', () => {
    for (const outcome of ['passkey-added', 'passkey-skipped']) {
      const original = completed(outcome);
      const replacement = advanceAccountSetup(original, { type: 'recovery-regenerated', version: replacementBatchId });
      assert.equal(replacement.recoveryVersion, replacementBatchId);
      assert.notEqual(replacement.recoveryVersion, original.recoveryVersion);
      assert.equal(replacement.acknowledgedVersion, null);
      assert.equal(replacement.passkey, 'not-chosen');
      assert.equal(replacement.registered, true);
      assert.equal(replacement.emailVerified, true);
      assert.equal(replacement.authenticatorVerified, true);
      blocked('passkey-setup', replacement);
      blocked('setup-complete', replacement);
      const saved = advanceAccountSetup(replacement, { type: 'recovery-acknowledged', version: replacement.recoveryVersion });
      blocked('setup-complete', saved);
      assert.equal(canOpenAccountSetupScreen('setup-complete', advanceAccountSetup(saved, { type: outcome })), true);
    }
  });

  test('re-registration clears the prior account flow, recovery batch and passkey decision', () => {
    const regenerated = advanceAccountSetup(completed('passkey-added'), { type: 'recovery-regenerated', version: replacementBatchId });
    const saved = advanceAccountSetup(regenerated, { type: 'recovery-acknowledged', version: replacementBatchId });
    const original = advanceAccountSetup(saved, { type: 'passkey-added' });
    const replacement = advanceAccountSetup(original, { type: 'registered', email: 'different-fixture@example.invalid' });
    assert.deepEqual(replacement, { ...initialAccountSetupProgress(), email: 'different-fixture@example.invalid', registered: true });
    assert.equal(original.email, email);
    blocked('authenticator-setup', replacement);
    blocked('setup-complete', replacement);
  });

  test('successful transitions return new progress without mutating frozen prior values', () => {
    const original = Object.freeze(registered());
    const next = advanceAccountSetup(original, { type: 'email-verified' });
    assert.notEqual(next, original);
    assert.equal(original.emailVerified, false);
    assert.equal(next.emailVerified, true);
    const another = initialAccountSetupProgress();
    assert.notEqual(another, initialAccountSetupProgress());
  });

  test('registration accepts password lengths8 and128 and rejects7 and129', () => {
    for (const length of [8, 128]) {
      const password = 'a'.repeat(length);
      assert.deepEqual(validateRegistration(values({ password, confirmPassword: password })), {});
    }
    for (const [length, error] of [[7, 'passwordTooShort'], [129, 'passwordTooLong']]) {
      const password = 'a'.repeat(length);
      assert.deepEqual(validateRegistration(values({ password, confirmPassword: password })), { password: error });
    }
  });

  test('password spaces are preserved when checking length and exact confirmation', () => {
    const password = '  pass  ';
    assert.equal(password.length, 8);
    assert.deepEqual(validateRegistration(values({ password, confirmPassword: password })), {});
    assert.deepEqual(validateRegistration(values({ password, confirmPassword: password.trim() })), { confirmPassword: 'passwordMismatch' });
  });

  test('password confirmation requires exact characters and case', () => {
    assert.deepEqual(validateRegistration(values({ confirmPassword: 'Fixture-password' })), { confirmPassword: 'passwordMismatch' });
    assert.deepEqual(validateRegistration(values({ confirmPassword: '' })), { confirmPassword: 'passwordMismatch' });
  });

  test('blank display names fail while padded meaningful names remain accepted without modifying input', () => {
    for (const name of ['', '   ', '\t\n', '\u2003']) assert.equal(validateRegistration(values({ name })).name, 'nameRequired');
    const input = Object.freeze(values({ name: '  Onboarding fixture  ' }));
    assert.deepEqual(validateRegistration(input), {});
    assert.equal(input.name, '  Onboarding fixture  ');
  });

  test('email syntax rejects malformed addresses and accepts trimmed plus-addresses without rewriting input', () => {
    for (const address of ['', 'missing-at.example.invalid', 'missing-domain@', 'one@@example.invalid', 'has space@example.invalid', 'one@example']) {
      assert.equal(validateRegistration(values({ email: address })).email, 'emailInvalid', address);
    }
    const input = Object.freeze(values({ email: '  onboarding+fixture@example.invalid  ' }));
    assert.deepEqual(validateRegistration(input), {});
    assert.equal(input.email, '  onboarding+fixture@example.invalid  ');
  });

  test('invalid registration fields report independent actionable errors together', () => {
    assert.deepEqual(validateRegistration({ name: ' ', email: 'invalid', password: 'short', confirmPassword: 'different' }), {
      name: 'nameRequired', email: 'emailInvalid', password: 'passwordTooShort', confirmPassword: 'passwordMismatch',
    });
  });
});

describe('Password reset page and client', async () => {
  const jsxRuntime = require('react/jsx-runtime');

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

  test('reset methods delegate to the maintained client with exact callback and per-request language', async () => {
    const f = fixture();
    f.setHandler(async () => ({ data: { status: true } }));
    const client = f.createPasswordResetClient('https://fixture.example.test');
    const request = { email: 'synthetic@example.invalid', redirectTo: 'https://fixture.example.test/sw/reset-password' };
    assert.deepEqual(await client.requestPasswordReset(request, 'sw'), { data: { status: true } });
    assert.deepEqual(f.calls[0], { operation: 'requestPasswordReset', args: [request, { headers: { 'x-jambo-finance-locale': 'sw' } }] });
    const reset = { newPassword: 'transient-new-password', token: 'synthetic-reset-token' };
    assert.deepEqual(await client.resetPassword(reset, 'en'), { data: { status: true } });
    assert.deepEqual(f.calls[1], { operation: 'resetPassword', args: [reset, { headers: { 'x-jambo-finance-locale': 'en' } }] });
    for (const configuration of f.configurations) {
      assert.equal(configuration.baseURL, 'https://fixture.example.test');
      assert.equal(configuration.fetchOptions.credentials, 'include');
      assert.equal(configuration.fetchOptions.cache, 'no-store');
      assert.equal(configuration.fetchOptions.throw, false);
    }
  });

  test('a reset success requires the native acknowledgement and returns no extra response credentials', async () => {
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture();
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
});

describe('Email verification delivery', async () => {
  const { Headers } = globalThis;
  const nativeApi = await import(require.resolve('better-auth/api'));
  const { eq, sql } = require('drizzle-orm');
  const { pgTable, text } = require('drizzle-orm/pg-core');
  const user = pgTable('user', { id: text('id'), email: text('email') });
  const source = await readFile(path.join(app, 'src/server/authentication/email-verification-otp.ts'), 'utf8');
  const compiled = typescript.transpileModule(source, {
    fileName: 'email-verification-otp.ts', reportDiagnostics: true,
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
  });
  assert.equal(compiled.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);

  const email = 'synthetic-existing@example.invalid';
  const savedAccount = { id: 'synthetic-existing-user', email };
  const input = context => ({
    body: { email, type: 'email-verification' }, context,
    asResponse: false, returnHeaders: true, returnStatus: true,
  });

  // Exercise the actual application transaction/delivery wrapper. Only native code
  // preparation and SQL are replaced; native PostgreSQL cases own those semantics.
  // The scheduler deliberately returns immediately, as Next.after does in the app.
  function fixture() {
    const state = {
      activeTransaction: false, committed: false, events: [], deliveries: 0,
      code: 'previous-code', failStorage: false, scheduled: [],
      deliver: async () => undefined,
    };
    async function nativePreparation(options, context) {
      assert.equal(state.activeTransaction, true);
      if (state.failStorage) throw new Error('Synthetic private storage failure');
      state.code = 'new-code';
      await context.runInBackgroundOrAwait(options.sendVerificationOTP({
        email, otp: '012345', type: 'email-verification',
      }, context));
    }
    function emailOTP(options) {
      const sendVerificationOTP = Object.assign(async ({ context }) => {
        await context.internalAdapter.findUserByEmail(email);
        await nativePreparation(options, context);
        return { response: { success: true }, headers: new Headers(), status: 200 };
      }, { path: '/email-otp/send-verification-otp', options: {} });
      return {
        endpoints: { sendVerificationOTP, verifyEmailOTP: Object.assign(async () => undefined, { path: '/email-otp/verify-email', options: {} }) },
        hooks: { after: [{ handler: async ({ context }) => nativePreparation(options, context) }] },
      };
    }
    const loaded = { exports: {} };
    new Function('exports', 'module', 'require', compiled.outputText)(loaded.exports, loaded, name => {
      if (name === 'server-only') return {};
      if (name === 'node:async_hooks') return require(name);
      if (name === 'better-auth/api') return { ...nativeApi, createAuthMiddleware: handler => handler };
      if (name === 'better-auth/plugins/email-otp') return { emailOTP };
      if (name === 'drizzle-orm') return { eq, sql };
      if (name === '../../database/authentication') return { user };
      if (name === './options') return { emailVerificationOTPOptions: {} };
      if (name === './email') return { async sendEmailVerificationOTP() {
        state.events.push('delivery-started');
        assert.equal(state.activeTransaction, false, 'Provider work must not hold the account/code transaction.');
        assert.equal(state.committed, true, 'Code storage must commit before provider work.');
        state.deliveries++;
        await state.deliver();
        state.events.push('delivery-accepted');
      } };
      assert.fail(`Unexpected delivery-test dependency: ${name}`);
    });
    const context = {
      logger: { error() {} },
      responseHeaders: new Headers({ 'set-cookie': 'synthetic-cookie', location: '/synthetic-location' }),
      newSession: { synthetic: true }, returned: { synthetic: true },
      internalAdapter: {
        async findUserByEmail() { return { user: savedAccount }; },
        async deleteVerificationByIdentifier() { state.code = null; },
      },
      runInBackgroundOrAwait(promise) {
        state.scheduled.push(Promise.resolve(promise).catch(() => {}));
        return undefined;
      },
    };
    const plugin = loaded.exports.createEmailVerificationOTP(async work => {
      assert.equal(state.activeTransaction, false);
      state.activeTransaction = true;
      state.events.push('transaction-started');
      const previousCode = state.code;
      const selection = { from() { return this; }, where() { return this; },
        async limit() { return [savedAccount]; }, async for() { return [savedAccount]; } };
      try {
        const value = await work({ async execute() {}, select() { return selection; } });
        state.events.push('transaction-committed');
        state.committed = true;
        return value;
      } catch (error) {
        state.code = previousCode;
        state.events.push('transaction-rolled-back');
        throw error;
      } finally { state.activeTransaction = false; }
    });
    return {
      state, context,
      resend: () => plugin.endpoints.sendVerificationOTP(input(context)),
      signup: (account = savedAccount) => {
        context.returned = { token: null, user: account };
        return plugin.hooks.after[0].handler({ context });
      },
    };
  }

  test('resend waits for post-commit provider acceptance even with a schedule-only background handler', { timeout: 5_000 }, async () => {
    const f = fixture();
    const entered = Promise.withResolvers(), accepted = Promise.withResolvers();
    f.state.deliver = async () => { entered.resolve(); await accepted.promise; };
    let settled = false;
    const operation = f.resend().finally(() => { settled = true; });
    try {
      await Promise.race([entered.promise, operation.then(() => assert.fail('Resend settled before provider work began.'))]);
      await nextTurn();
      assert.equal(settled, false, 'A pending provider call must not report resend success.');
      assert.equal(f.state.code, 'new-code');
      assert.equal(f.state.activeTransaction, false);
      assert.deepEqual(f.state.events, ['transaction-started', 'transaction-committed', 'delivery-started']);
      accepted.resolve();
      assert.deepEqual((await operation).response, { success: true });
      assert.equal(f.state.deliveries, 1);
      assert.equal(f.state.events.at(-1), 'delivery-accepted');
    } finally { accepted.resolve(); await operation; }
  });

  for (const name of ['provider rejection', 'network timeout']) {
    test(`resend ${name} returns a sanitized delivery error after code commit`, async () => {
      const f = fixture();
      f.state.deliver = async () => { throw new Error(`Synthetic private ${name}`); };
      await assert.rejects(f.resend(), error => {
        assert.equal(error.statusCode, 503);
        assert.equal(error.body.code, 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE');
        assert(!JSON.stringify(error.body).includes('Synthetic private'));
        return true;
      });
      assert.equal(f.state.code, 'new-code', 'Provider failure must not undo committed native code storage.');
      assert.equal(f.context.responseHeaders.has('set-cookie'), false);
      assert.equal(f.context.responseHeaders.has('location'), false);
      assert.equal(f.context.newSession, null);
      assert.equal(f.state.events.includes('transaction-rolled-back'), false);
    });
  }

  test('signup reports delivery-unavailable after account/code commit instead of a success receipt', async () => {
    const f = fixture();
    f.state.deliver = async () => { throw new Error('Synthetic private provider rejection'); };
    const result = await f.signup();
    assert.equal(result.emailVerification, 'delivery-unavailable');
    assert.deepEqual(result.user, savedAccount);
    assert.equal(result.token, null);
    assert.equal(f.state.code, 'new-code');
    assert.equal(f.state.deliveries, 1);
  });

  test('signup storage failure retains its distinct unconfirmed receipt and never sends', async () => {
    const f = fixture();
    f.state.failStorage = true;
    assert.equal((await f.signup()).emailVerification, 'unconfirmed');
    assert.equal(f.state.code, 'previous-code');
    assert.equal(f.state.deliveries, 0);
  });

  test('neutral duplicate signup preserves the requested receipt without replacing or sending a code', async () => {
    const f = fixture();
    assert.equal((await f.signup({ ...savedAccount, id: 'neutral-synthetic-id' })).emailVerification, 'requested');
    assert.equal(f.state.code, 'previous-code');
    assert.equal(f.state.deliveries, 0);
  });
});

describe('Native passkey options and reset quotas', async () => {
  const { Request } = globalThis;
  const [nativeAuth, nativeApi, nativeMemory, nativePasskey, nativeTwoFactor] = await Promise.all([
    import(require.resolve('better-auth/minimal')),
    import(require.resolve('better-auth/api')),
    import(require.resolve('better-auth/adapters/memory')),
    import(require.resolve('@better-auth/passkey')),
    import(require.resolve('better-auth/plugins/two-factor')),
  ]);
  const sources = new Map();
  for (const name of ['options', 'session-policy', 'passkey-user-verification']) {
    const source = await readFile(path.join(app, `src/server/authentication/${name}.ts`), 'utf8');
    sources.set(`./${name}`, typescript.transpileModule(source, {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
    }).outputText);
  }
  function createOptionsLoader(names, { allowFrameworkMarker = false } = {}) {
    const modules = new Map(names.map(name => [name, { source: sources.get(name) }]));
    function load(name) {
      if (allowFrameworkMarker && name === 'server-only') return {}; // Framework marker only; no plugin mock.
      if (name === 'better-auth/api') return nativeApi;
      if (name === '@better-auth/passkey') return nativePasskey;
      if (name === 'better-auth/plugins/two-factor') return nativeTwoFactor;
      const loaded = modules.get(name);
      assert(loaded, `Unexpected Auth options fixture dependency: ${name}`);
      if (!loaded.exports) {
        loaded.exports = {};
        new Function('require', 'exports', 'module', loaded.source)(load, loaded.exports, loaded);
      }
      return loaded.exports;
    }
    return load;
  }

  describe('HTTPS passkey options', () => {
    const load = createOptionsLoader(['./options', './session-policy', './passkey-user-verification'], { allowFrameworkMarker: true });

    test('actual app plugins derive the HTTPS RP ID and preserve a secure native challenge cookie with required verification', async () => {
      const { authenticationOptions } = load('./options');
      const { requirePasskeyUserVerificationOptions } = load('./passkey-user-verification');
      const origin = 'https://auth-origin.example.invalid';
      const rows = { user: [], account: [], session: [], verification: [], passkey: [], twoFactor: [], rateLimit: [] };
      // Every configured application option/plugin stays real, including database
      // rate limiting. Only persistence is memory, and the secret is synthetic.
      const auth = nativeAuth.betterAuth({ ...authenticationOptions,
        baseURL: origin, secret: 'Synthetic-Origin-Only-Secret-92-Not-For-Deployment!',
        database: nativeMemory.memoryAdapter(rows),
        plugins: [...authenticationOptions.plugins, requirePasskeyUserVerificationOptions()],
        logger: { disabled: true },
      });
      const response = await auth.handler(new Request(`${origin}/api/auth/passkey/generate-authenticate-options`, {
        headers: { origin, host: new URL(origin).host, 'x-forwarded-for': '192.0.2.52' },
      }));
      assert.equal(response.status, 200);
      const options = await response.json();
      assert.equal(options.rpId, new URL(origin).hostname);
      assert.equal(options.userVerification, 'required');
      assert.equal(options.hints, undefined);
      assert.equal(typeof options.challenge === 'string' && options.challenge.length > 0, true);
      assert.equal(rows.verification.length, 1);

      const context = await auth.$context;
      const challengeCookieName = context.createAuthCookie('better-auth-passkey').name;
      const challengeCookies = response.headers.getSetCookie().filter(cookie => cookie.split('=', 1)[0] === challengeCookieName);
      assert.equal(challengeCookies.length, 1);
      // Inspect attributes only: assertion failures must never print signed cookie
      // values, challenges or the synthetic secret.
      const attributes = new Set(challengeCookies[0].split(';').slice(1).map(value => value.trim().toLowerCase()));
      assert.equal(challengeCookieName.startsWith('__Secure-'), true);
      assert.equal(attributes.has('secure'), true);
      assert.equal(attributes.has('httponly'), true);
      assert.equal(attributes.has('samesite=lax'), true);
      assert.equal(attributes.has('path=/'), true);
      assert.equal(context.rateLimit.enabled, true);
      assert.equal(context.options.rateLimit.storage, 'database');

      for (const [preference, hints] of [['nearby', ['hybrid']], ['invalid', undefined], ['nearby, nearby', undefined]]) {
        const preferred = await auth.handler(new Request(`${origin}/api/auth/passkey/generate-authenticate-options`, {
          headers: { origin, host: new URL(origin).host, 'x-forwarded-for': '192.0.2.52',
            'x-jambo-finance-passkey-device': preference },
        }));
        assert.equal(preferred.status, 200);
        const { challenge, hints: returnedHints, ...returned } = await preferred.json();
        const { challenge: nativeChallenge, ...expected } = options;
        assert.equal(typeof challenge === 'string' && challenge.length > 0 && challenge !== nativeChallenge, true);
        assert.deepEqual(returned, expected);
        assert.deepEqual(returnedHints, hints);
        assert.equal(preferred.headers.getSetCookie().filter(cookie => cookie.startsWith(challengeCookieName + '=')).length, 1);
      }
    });
  });

  describe('Native reset quotas', () => {
    const { authenticationOptions } = createOptionsLoader(['./options', './session-policy'])('./options');
    const origin = 'https://password-reset.example.invalid';

    function fixture() {
      const now = new Date();
      const rows = { user: [{ id: 'reset-rate-user', name: 'Synthetic account',
        email: 'synthetic@example.invalid', emailVerified: true, createdAt: now, updatedAt: now }],
      account: [], session: [], verification: [], rateLimit: [], twoFactor: [], passkey: [] };
      let captured = 0;
      const makeAuth = () => nativeAuth.betterAuth({
        ...authenticationOptions,
        baseURL: origin,
        secret: 'Synthetic-Reset-Rate-Limit-Secret-Only-83!',
        database: nativeMemory.memoryAdapter(rows),
        emailAndPassword: { ...authenticationOptions.emailAndPassword,
          async sendResetPassword() { captured++; } },
        logger: { disabled: true },
      });
      const auth = makeAuth();
      async function call(endpoint, body, address, instance = auth) {
        return instance.handler(new Request(`${origin}/api/auth${endpoint}`, {
          method: 'POST', headers: { origin, host: new URL(origin).host,
            'content-type': 'application/json', 'x-forwarded-for': address },
          body: JSON.stringify(body),
        }));
      }
      return { rows, auth, makeAuth, call, captured: () => captured };
    }

    test('saved database rate limiting applies the native reset-request quota to known and unknown emails', async () => {
      const f = fixture();
      const context = await f.auth.$context;
      assert.equal(context.rateLimit.enabled, true);
      assert.equal(context.rateLimit.storage, 'database');
      for (const [email, address] of [['synthetic@example.invalid', '192.0.2.61'],
        ['missing@example.invalid', '192.0.2.62']]) {
        const body = { email, redirectTo: `${origin}/en/reset-password` };
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await f.call('/request-password-reset', body, address);
          assert.equal(response.status, 200);
          assert.equal((await response.json()).status, true);
        }
        // A second native instance consults the same database records. No process-
        // local counter or custom rule replaces the installed limiter in this test.
        const response = await f.call('/request-password-reset', body, address, f.makeAuth());
        assert.equal(response.status, 429);
        const delay = Number(response.headers.get('x-retry-after'));
        assert(delay > 0 && delay <= 60);
      }
      assert.equal(f.captured(), 3);
      assert.equal(f.rows.verification.length, 3);
      assert.equal(f.rows.session.length, 0);
      assert.equal(f.rows.rateLimit.length, 2);
    });

    test('reset submissions retain native global throttling before token verification', async () => {
      const f = fixture();
      const context = await f.auth.$context;
      const body = { token: 'synthetic-invalid-token', newPassword: 'Synthetic-New-Password-83!' };
      const address = '192.0.2.63';
      assert.equal((await f.call('/reset-password', body, address)).status, 400);
      assert.equal(f.rows.rateLimit.length, 1);
      // Exhaust only this fixture's native database counter; do not sleep or alter
      // the product quota just to make the test fast.
      f.rows.rateLimit[0].count = context.rateLimit.max;
      const response = await f.call('/reset-password', body, address, f.makeAuth());
      assert.equal(response.status, 429);
      assert(Number(response.headers.get('x-retry-after')) > 0);
      assert.equal(f.captured(), 0);
      assert.equal(f.rows.session.length, 0);
    });
  });
});

describe('Auth origin redirects', async () => {
  const { getPathMatch } = require('next/dist/shared/lib/router/utils/path-match.js');
  const { matchHas, prepareDestination } = require('next/dist/shared/lib/router/utils/prepare-destination.js');
  const { NextURL } = require('next/dist/server/web/next-url.js');
  const { getRelativeURL } = require('next/dist/shared/lib/router/utils/relativize-url.js');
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
});

describe('Auth ingress policy', async () => {
  const { AbortController, Headers, Request } = globalThis;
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
});

describe('Mounted Auth routes', async () => {
  const { AbortController, ReadableStream, Request, Response, TextEncoder } = globalThis;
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
    'src/server/authentication/authenticator-replacement-plugin.ts',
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
  function loadRoute(kind, overrides = {}, createNativeHandler) {
    const env = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin, ...overrides };
    for (const name of ['BETTER_AUTH_SECRET', 'DATABASE_URL', 'AWS_PROFILE']) {
      Object.defineProperty(env, name, { get() { return assert.fail(`${name} must not be read by HTTP admission.`); } });
    }
    const boundary = evaluate(sources[0], env, name => { assert.equal(name, 'node:net'); return { isIP }; });
    const state = { runtimeImports: 0, factories: 0, nativeRequests: [], onboardingRequests: [] };
    const authentication = {};
    const handleNative = createNativeHandler?.(boundary);
    const routes = evaluate(sources[kind === 'native' ? 1 : 2], env, name => {
      if (name === '@/configuration/authentication-access') return boundary;
      if (name === 'better-auth/next-js') return { toNextJsHandler(auth) {
        assert.equal(auth, authentication);
        const handler = async request => {
          state.nativeRequests.push(request);
          if (handleNative) return handleNative(request);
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

  describe('Authenticator replacement transport', () => {
    const prefix = '/api/auth/authenticator-replacement';
    const viewer = { userId: 'synthetic-viewer', sessionId: 'synthetic-session' };
    const attemptId = '11111111-2222-4333-8444-555555555555';
    const startBody = { password: 'synthetic-password', expectedViewer: viewer };
    const requestHeaders = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
      'x-forwarded-for': '127.0.0.1', cookie: 'synthetic=opaque' };

    async function fixture() {
      const [nativeAuth, nativeApi, nativeMemory] = await Promise.all([
        import(require.resolve('better-auth/minimal')),
        import(require.resolve('better-auth/api')),
        import(require.resolve('better-auth/adapters/memory')),
      ]);
      const calls = [];
      const staged = { attemptId, totpURI: 'otpauth://totp/Synthetic?secret=TESTONLY', expiresAt: '2030-01-01T00:00:00.000Z' };
      const rows = { user: [], account: [], session: [], verification: [], rateLimit: [] };
      const services = {
        async beginAuthenticatorReplacement(headers, password, expectedViewer) {
          calls.push({ operation: 'start', cookie: headers.get('cookie'), password, expectedViewer });
          if (password === 'invalid-password') {
            throw new nativeApi.APIError('BAD_REQUEST', { code: 'INVALID_PASSWORD', message: 'private diagnostic' });
          }
          return { ...staged, neverExpose: 'synthetic internal field' };
        },
        async confirmAuthenticatorReplacement(headers, id, code) {
          calls.push({ operation: 'confirm', cookie: headers.get('cookie'), id, code });
          if (code === '000000') throw new Error('private exception');
        },
        async cancelAuthenticatorReplacement(headers, id) {
          calls.push({ operation: 'cancel', cookie: headers.get('cookie'), id });
        },
      };
      const makeRoutes = () => loadRoute('native', {}, boundary => {
        const { authenticatorReplacementPlugin } = evaluate(sources[3], {}, name => {
          if (name === 'server-only') return {};
          if (name === '../../configuration/authentication-access') return boundary;
          if (name === 'better-auth/api') return nativeApi;
          if (name === './authenticator-replacement') return services;
          assert.fail(`Unexpected replacement plugin dependency: ${name}`);
        });
        return nativeAuth.betterAuth({
          baseURL: origin, secret: 'Synthetic-Replacement-Transport-Secret-9-Only!',
          database: nativeMemory.memoryAdapter(rows), plugins: [authenticatorReplacementPlugin()],
          rateLimit: { enabled: true, storage: 'database' }, logger: { disabled: true }, telemetry: { enabled: false },
        }).handler;
      }).routes;
      const routes = makeRoutes();
      const post = (operation, body, headers, target = routes) => target.POST(new Request(`${origin}${prefix}/${operation}`, {
        method: 'POST', headers: { host: 'localhost:3000', origin, ...requestHeaders, ...headers }, body,
      }));
      return { calls, rows, staged, makeRoutes, routes, post };
    }

    test('admits only exact same-origin POST paths across each configured transport', async () => {
      for (const profile of [
        { settings: {}, make: request, origin },
        { settings: ngrokSettings, make: ngrokRequest, origin: ngrokOrigin },
        { settings: deployedSettings, make: deployedRequest, origin: deployedOrigin },
      ]) {
        const { routes, state } = loadRoute('native', profile.settings);
        for (const operation of ['start', 'confirm', 'cancel']) {
          const url = `${prefix}/${operation}`;
          assert.equal((await routes.POST(profile.make(url, 'POST'))).status, 200);
          assert.equal(state.nativeRequests.at(-1).url, profile.origin + url);
          for (const [method, suffix, headers] of [
            ['GET', '', {}], ['HEAD', '', {}], ['DELETE', '', {}], ['POST', '/', {}], ['POST', '?unused=value', {}],
            ['POST', '', { origin: 'https://foreign.invalid' }], ['POST', '', { 'sec-fetch-site': 'cross-site' }],
          ]) assert.equal((await routes[method](profile.make(url + suffix, method, headers))).status, 404);
        }
        assert.equal((await routes.POST(profile.make(`${prefix}/replace`, 'POST'))).status, 404);
        assert.equal(state.runtimeImports, 3);
      }
    });

    test('mounted actions return only documented receipts, with no cookies or redirects', async () => {
      const f = await fixture();
      for (const [operation, input, expected] of [
        ['start', startBody, f.staged], ['confirm', { attemptId, code: '012345' }, { success: true }],
        ['cancel', { attemptId }, { success: true }],
      ]) {
        const response = await f.post(operation, JSON.stringify(input));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('set-cookie'), null);
        assert.equal(response.headers.get('location'), null);
        assert.deepEqual(await response.json(), expected);
      }
      assert.deepEqual(f.calls, [
        { operation: 'start', cookie: requestHeaders.cookie, password: startBody.password, expectedViewer: viewer },
        { operation: 'confirm', cookie: requestHeaders.cookie, id: attemptId, code: '012345' },
        { operation: 'cancel', cookie: requestHeaders.cookie, id: attemptId },
      ]);
      const rejected = await f.post('start', JSON.stringify({ ...startBody, password: 'invalid-password' }));
      assert.equal(rejected.status, 400);
      assert.deepEqual(await rejected.json(), { code: 'INVALID_PASSWORD' });
      const unavailable = await f.post('confirm', JSON.stringify({ attemptId, code: '000000' }));
      assert.equal(unavailable.status, 503);
      assert.deepEqual(await unavailable.json(), { code: 'AUTHENTICATOR_REPLACEMENT_UNAVAILABLE' });
    });

    test('rejects malformed and unbounded input before calling replacement services', async () => {
      const f = await fixture();
      for (const [operation, body, headers, status] of [
        ['start', JSON.stringify({ ...startBody, userId: 'extra' }), {}, 400],
        ['start', JSON.stringify({ ...startBody, expectedViewer: { userId: viewer.userId } }), {}, 400],
        ['start', JSON.stringify(startBody), { 'content-type': 'text/plain' }, 415],
        ['confirm', '{', {}, 400],
        ['confirm', JSON.stringify({ attemptId, code: '012345' }), { 'content-length': '4097' }, 413],
        ['confirm', JSON.stringify({ attemptId, code: '012345' }), { 'content-length': '0' }, 400],
        ['confirm', 'x'.repeat(4097), {}, 413],
        ['confirm', JSON.stringify({ attemptId, code: '12345x' }), {}, 400],
        ['confirm', JSON.stringify({ attemptId, code: '012345\n' }), {}, 400],
        ['cancel', JSON.stringify({ attemptId }), { 'content-encoding': 'gzip' }, 415],
        ['cancel', JSON.stringify({ attemptId: 'wrong' }), {}, 400],
        ['cancel', JSON.stringify({ attemptId: `${attemptId}\n` }), {}, 400],
        ['cancel', new Uint8Array([0xc3, 0x28]), {}, 400],
      ]) {
        const response = await f.post(operation, body, headers);
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
      }
      assert.equal(f.calls.length, 0);
    });

    test('an aborted upload cancels its reader without calling the service', async () => {
      const f = await fixture();
      const controller = new AbortController();
      let sent = false;
      let canceled = false;
      const body = new ReadableStream({
        pull(stream) {
          if (sent) return;
          sent = true;
          stream.enqueue(new TextEncoder().encode('{'));
          controller.abort();
        },
        cancel() { canceled = true; },
      }, { highWaterMark: 0 });
      const response = await f.routes.POST(new Request(`${origin}${prefix}/start`, {
        method: 'POST', headers: { host: 'localhost:3000', origin, ...requestHeaders },
        body, signal: controller.signal, duplex: 'half',
      }));
      assert.equal(response.status, 400);
      assert.equal(canceled, true);
      assert.equal(f.calls.length, 0);
    });

    test('native quotas are shared across instances and reject before parsing or executing a blocked action', async () => {
      const f = await fixture();
      for (let i = 0; i < 5; i++) assert.equal((await f.post('start', JSON.stringify(startBody))).status, 200);
      const anotherInstance = f.makeRoutes();
      const blockedBody = new ReadableStream({ pull() { assert.fail('A limited request body must not be read.'); } }, { highWaterMark: 0 });
      const blocked = await anotherInstance.POST(new Request(`${origin}${prefix}/start`, {
        method: 'POST', headers: { host: 'localhost:3000', origin, ...requestHeaders }, body: blockedBody, duplex: 'half',
      }));
      assert.equal(blocked.status, 429);
      const retryAfter = Number(blocked.headers.get('x-retry-after'));
      assert(retryAfter > 0 && retryAfter <= 60);
      assert.equal(blocked.headers.get('cache-control'), 'private, no-store');
      assert.equal(f.calls.length, 5);
      assert.equal(f.rows.rateLimit.length, 1);
      assert.equal((await f.post('cancel', JSON.stringify({ attemptId }), {}, anotherInstance)).status, 200);
      assert.equal(f.rows.rateLimit.length, 2);
    });
  });
});

describe('Verification code rendering and capture', async () => {
  const { Request } = globalThis;
  const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
  const catalogRoot = fileURLToPath(new URL('../../message-catalogs/', import.meta.url));
  const emailSourceRoot = path.join(sourceRoot, 'email') + path.sep;
  const callbackPath = path.join(sourceRoot, 'server/authentication/email.ts');
  const transportPath = path.join(sourceRoot, 'server/email');
  const portableComponentPath = fileURLToPath(new URL('../../../../packages/mail/src/components/guiding-thread-email.tsx', import.meta.url));

  // Compile only the actual email modules in memory. The real React Email/next-intl
  // renderers run; the sole delivery boundary is captured before any AWS import.
  function fixture({ failSend = false } = {}) {
    const cache = new Map();
    const sent = [];
    function load(filename) {
      if (filename.endsWith('.json')) {
        assert.ok(filename.startsWith(catalogRoot), 'Only owned message catalogs may load.');
        return JSON.parse(readFileSync(filename, 'utf8'));
      }
      assert.ok(filename.startsWith(emailSourceRoot) || filename === callbackPath || filename === portableComponentPath,
        `Unexpected source dependency: ${filename}`);
      if (cache.has(filename)) return cache.get(filename).exports;
      const loaded = { exports: {} };
      cache.set(filename, loaded);
      const compiled = typescript.transpileModule(readFileSync(filename, 'utf8'), { fileName: filename, reportDiagnostics: true, compilerOptions: {
        module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
        jsx: typescript.JsxEmit.ReactJSX, esModuleInterop: true,
      } });
      assert.equal(compiled.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);
      new Function('module', 'exports', 'require', compiled.outputText)(loaded, loaded.exports, name => {
        if (name === 'server-only') return {};
        if (name === '@jambo-finance/mail/components/guiding-thread-email') return load(portableComponentPath);
        if (name.startsWith('.')) {
          const candidate = path.resolve(path.dirname(filename), name);
          if (candidate === transportPath) return { async sendEmail(message) {
            if (failSend) throw new Error('synthetic-send-failure');
            sent.push(message);
          } };
          const selected = ['', '.ts', '.tsx', '/index.tsx'].map(extension => candidate + extension)
            .find(value => existsSync(value) && !value.endsWith('/email/templates'));
          assert.ok(selected, `Missing email source: ${name}`);
          return load(selected);
        }
        assert.ok(['react', 'react/jsx-runtime', 'react-email', 'next-intl', '@jambo-finance/mail/types'].includes(name),
          `Unexpected runtime dependency: ${name}`);
        return require(name);
      });
      return loaded.exports;
    }
    return {
      ...load(path.join(sourceRoot, 'email/copy.ts')),
      ...load(path.join(sourceRoot, 'email/render.tsx')),
      ...load(callbackPath),
      sent,
    };
  }

  const sentAt = new Date('2026-11-09T08:00:00.000Z');
  const sampleCode = '012345';

  test('OTP capture accepts one standalone six-digit code and rejects missing or ambiguous codes', () => {
    assert.equal(findCapturedVerificationCode({ text: 'Jambo Finance\n\n012345\n\nExpires in five minutes.' }), '012345');
    for (const message of [undefined, {}, { text: 'Code in URL https://example.invalid/123456' },
      { text: '12345' }, { text: '1234567' }, { text: '123456\n234567' }]) {
      assert.throws(() => findCapturedVerificationCode(message));
    }
  });

  for (const locale of ['en', 'sw']) {
    test(`verification code renders as readable HTML/text without an action URL (${locale})`, async () => {
      const f = fixture();
      const content = f.getEmailVerificationCodeContent(locale);
      const message = await f.renderEmail({ template: 'verify-email', locale, content,
        verificationCode: sampleCode, sentAt });
      assert.equal(message.subject, content.subject);
      assert.ok(message.html.includes(sampleCode));
      assert.ok(message.text.includes(sampleCode), 'Leading zero must survive text conversion.');
      assert.ok(message.text.includes(content.expiry));
      assert.match(content.expiry, /5/);
      assert.ok(message.html.includes(`lang="${locale === 'sw' ? 'sw-TZ' : 'en'}"`));
      assert.doesNotMatch(message.html, /<a(?:\s|>)/i);
      assert.doesNotMatch(message.html, /class="mail-action"/);
      assert.doesNotMatch(message.text, /https?:\/\//);
      assert.equal(message.subject.includes(sampleCode), false);
      assert.equal(Object.hasOwn(content, 'cta'), false);
      assert.equal(Object.hasOwn(content, 'fallback'), false);
      assert.ok(message.text.includes('© 2026 Jambo Finance'));
      assert.equal(f.sent.length, 0, 'Rendering must not send.');
    });
  }

  test('link verification and password-reset email rendering remain available', async () => {
    const f = fixture();
    for (const template of ['verify-email', 'reset-password']) {
      const content = f.getEmailContent(template, 'en');
      const actionUrl = `https://example.invalid/${template}?token=synthetic-only`;
      const rendered = await f.renderEmail({ template, locale: 'en', content, actionUrl, sentAt });
      assert.ok(rendered.html.includes('mail-action'));
      assert.ok(rendered.text.includes(actionUrl));
      assert.ok(rendered.text.includes(content.intro));
      assert.equal(rendered.text.includes(sampleCode), false);
    }
  });

  test('verification code input rejects links, other template purposes and malformed digits', async () => {
    const f = fixture();
    const valid = { template: 'verify-email', locale: 'en',
      content: f.getEmailVerificationCodeContent('en'), verificationCode: sampleCode, sentAt };
    for (const verificationCode of ['', '12345', '1234567', '12 345', '１２３４５６', '<b>12</b>', undefined]) {
      await assert.rejects(f.renderEmail({ ...valid, verificationCode }), /six numeric digits/);
    }
    await assert.rejects(f.renderEmail({ ...valid, actionUrl: 'https://example.invalid/?otp=' + sampleCode }), /must not include an action URL/);
    await assert.rejects(f.renderEmail({ ...valid, template: 'reset-password' }), /another template/);
    for (const key of ['codeLabel', 'expiry']) {
      await assert.rejects(f.renderEmail({ ...valid, content: { ...valid.content, [key]: '' } }), /localized email content/);
    }
  });

  test('shared code-email copy remains escaped and header controls remain rejected', async () => {
    const f = fixture();
    const input = { template: 'verify-email', locale: 'en',
      content: f.getEmailVerificationCodeContent('en'), verificationCode: sampleCode, sentAt };
    const rendered = await f.renderEmail({ ...input, content: { ...input.content, intro: '<script>synthetic</script>' } });
    assert.ok(rendered.html.includes('&lt;script&gt;synthetic&lt;/script&gt;'));
    assert.doesNotMatch(rendered.html, /<script>synthetic/);
    await assert.rejects(f.renderEmail({ ...input, content: { ...input.content, subject: 'Unsafe\r\nBcc: synthetic' } }), /header control/);
  });

  test('native OTP sender uses only the email-verification purpose and explicit request locale', async () => {
    const f = fixture();
    await f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode, type: 'email-verification' },
      new Request('https://example.invalid/api/auth/email-otp/send-verification-otp', {
        headers: { 'x-jambo-finance-locale': 'sw' },
      }));
    assert.equal(f.sent.length, 1);
    const message = f.sent[0];
    assert.equal(message.to, 'synthetic@example.invalid');
    assert.equal(message.subject, f.getEmailVerificationCodeContent('sw').subject);
    assert.ok(message.text.includes(sampleCode));
    assert.ok(message.html.includes('lang="sw-TZ"'));
    assert.equal(Object.hasOwn(message, 'otp'), false);
    assert.equal(Object.hasOwn(message, 'actionUrl'), false);
    assert.doesNotMatch(message.html, /<a(?:\s|>)/i);
  });

  test('missing or invalid OTP locale defaults to English without consulting cookies', async () => {
    for (const language of [undefined, '', 'SW', 'fr']) {
      const f = fixture();
      const request = language === undefined ? undefined : new Request('https://example.invalid/', {
        headers: { 'x-jambo-finance-locale': language, cookie: 'JAMBO_FINANCE_LOCALE=sw' },
      });
      await f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode, type: 'email-verification' }, request);
      assert.equal(f.sent[0].subject, f.getEmailVerificationCodeContent('en').subject);
    }
  });

  test('unsupported native OTP purposes and invalid codes never reach transport', async () => {
    const f = fixture();
    for (const type of ['sign-in', 'forget-password', 'change-email']) {
      await assert.rejects(f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode, type }), /Only email-verification/);
    }
    for (const otp of ['12345', '1234567', '12 345', '１２３４５６', null]) {
      await assert.rejects(f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp, type: 'email-verification' }), /six numeric digits/);
    }
    assert.equal(f.sent.length, 0);
  });

  test('OTP delivery failure propagates instead of reporting successful sending', async () => {
    const f = fixture({ failSend: true });
    await assert.rejects(f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode,
      type: 'email-verification' }), /synthetic-send-failure/);
    assert.equal(f.sent.length, 0);
  });
});

describe('Email verification transport', { concurrency: false }, async () => {
  const native = new Map(['better-auth/react', 'better-auth/client/plugins',
    '@better-auth/passkey/client', 'zustand/vanilla'].map(name => [name, require(name)]));
  const compiled = new Map();
  for (const name of ['flow-store', 'authentication-client', 'setup-state', 'passkey-enrollment-contract']) {
    const source = await readFile(new URL(`../../src/features/authentication/${name}.ts`, import.meta.url), 'utf8');
    const result = typescript.transpileModule(source, { reportDiagnostics: true,
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 } });
    assert.equal(result.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);
    compiled.set(`./${name}`, { source: result.outputText });
  }
  function load(name) {
    if (native.has(name)) return native.get(name);
    const record = compiled.get(name); assert(record, 'Unexpected OTP transport dependency');
    if (!record.exports) {
      record.exports = {};
      new Function('module', 'exports', 'require', record.source)(record, record.exports, load);
    }
    return record.exports;
  }
  const { createAuthenticationClient } = load('./authentication-client');
  const { createAuthenticationFlowStore } = load('./flow-store');
  const { Request, Response } = globalThis;
  const origin = 'https://otp-transport.example.invalid';
  const email = 'synthetic-existing@example.invalid';
  const verificationPath = '/api/auth/email-otp/verify-email';
  const version = '11111111-1111-4111-8111-111111111111';

  test('installed email OTP SDK and current store preserve verification receipts and authoritative-status failures', async t => {
    const scenarios = [
      { name: 'native success keeps token:null and moves a signed-out flow to explicit sign-in',
        response: { status: true, token: null, user: { id: 'existing-user' } },
        status: { state: 'signed-out' }, expected: { ok: true }, reads: 1, screen: 'sign-in' },
      { name: 'native503 stays unconfirmed without a follow-up read or false verification',
        response: { code: 'EMAIL_VERIFICATION_UNAVAILABLE' }, httpStatus: 503,
        expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 0 },
      { name: 'missing token acknowledgement cannot be relabelled successful',
        response: { status: true, user: { id: 'existing-user' } },
        expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 0 },
      { name: 'a failed authoritative status read remains unavailable after a successful native receipt',
        response: { status: true, token: null, user: { id: 'existing-user' } }, statusFails: true,
        expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 1, unavailable: true },
      { name: 'a different live session after verification cannot be treated as signed-out completion',
        response: { status: true, token: null, user: { id: 'existing-user' } },
        status: { state: 'authenticated', account: { id: 'other-user', email: 'other@example.invalid', emailVerified: true },
          session: { id: 'other-session', factorMethod: 'totp' }, authenticator: 'verified',
          recoveryCodesVersion: version, recoveryCodesAcknowledgedVersion: version,
          hasPasskey: false, setupComplete: true },
        expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 1 },
    ];
    for (const scenario of scenarios) await t.test(scenario.name, async () => {
      const savedFetch = globalThis.fetch;
      const requests = [];
      let reads = 0;
      try {
        // Only HTTP is substituted: the installed Better Auth client, its plugins
        // and the saved application store remain real. No cookie jar or DB exists.
        globalThis.fetch = async (input, options) => {
          const request = new Request(input, options);
          const url = new URL(request.url);
          assert.equal(url.origin, origin, 'External HTTP is forbidden');
          requests.push({ path: url.pathname, method: request.method, credentials: request.credentials,
            locale: request.headers.get('x-jambo-finance-locale') });
          assert.equal(request.method, 'POST');
          if (url.pathname === '/api/auth/sign-up/email') {
            return Response.json({ token: null, emailVerification: 'requested', user: { id: 'neutral-user' } });
          }
          if (url.pathname === '/api/auth/email-otp/send-verification-otp') {
            const body = await request.json();
            assert(body.email === email && body.type === 'email-verification');
            return Response.json({ success: true });
          }
          assert.equal(url.pathname, verificationPath, 'Unexpected HTTP is forbidden');
          const body = await request.json();
          assert(body.email === email && body.otp === '123456', 'Only the synthetic in-memory code is submitted');
          return Response.json(scenario.response, { status: scenario.httpStatus ?? 200 });
        };
        const store = createAuthenticationFlowStore({ client: createAuthenticationClient(origin),
          callbackURL: `${origin}/sw/sign-in`,
          async acknowledge() { assert.fail('Recovery acknowledgement is outside this test'); },
          async readStatus() {
            reads++;
            if (scenario.statusFails) throw new Error('Synthetic authoritative status failure');
            return scenario.status ?? { state: 'signed-out' };
          },
        });
        await store.register({ name: 'Synthetic Existing Account', email,
          password: 'Synthetic-Existing-Password-42!', confirmPassword: 'Synthetic-Existing-Password-42!' }, 'sw');
        assert.equal(store.getSnapshot().screen, 'email-verification');
        assert.deepEqual(await store.resendEmail('sw'), { ok: true });
        assert.deepEqual(await store.verifyEmailCode('123456', 'sw'), scenario.expected);
        assert.equal(reads, scenario.reads);
        assert.equal(store.getSnapshot().screen, scenario.screen ?? 'email-verification');
        assert.equal(store.getSnapshot().unavailable, scenario.unavailable ?? false);
        assert.equal(store.getSnapshot().emailVerification, scenario.expected.ok ? 'verified' : 'sent');
        assert.deepEqual(requests.map(item => item.path), ['/api/auth/sign-up/email',
          '/api/auth/email-otp/send-verification-otp', verificationPath]);
        assert(requests.every(item => item.credentials === 'include' && item.locale === 'sw'));
        assert(!JSON.stringify(store.getSnapshot()).includes('123456'), 'The email code must not be retained');
      } finally { globalThis.fetch = savedFetch; }
    });
  });

  test('installed OTP client preserves delivery-unavailable receipts and explicit resend recovery', async () => {
    const savedFetch = globalThis.fetch;
    const requests = [];
    const deliveryFailure = { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', message: 'Synthetic delivery unavailable.' };
    const responses = [
      { status: 503, body: deliveryFailure },
      { status: 200, body: { success: true } },
      { status: 503, body: deliveryFailure },
      { status: 200, body: { success: true } },
    ];
    try {
      globalThis.fetch = async (input, options) => {
        const request = new Request(input, options);
        const url = new URL(request.url);
        assert.equal(url.origin, origin, 'External HTTP is forbidden');
        assert.equal(request.method, 'POST');
        assert.equal(request.credentials, 'include');
        assert.equal(request.headers.get('x-jambo-finance-locale'), 'sw');
        requests.push(url.pathname);
        const body = await request.json();
        assert.equal(body.email, email);
        if (url.pathname === '/api/auth/sign-up/email') {
          return Response.json({ token: null, emailVerification: 'delivery-unavailable', user: { id: 'neutral-user' } });
        }
        assert.equal(url.pathname, '/api/auth/email-otp/send-verification-otp');
        assert.equal(body.type, 'email-verification');
        const response = responses.shift();
        assert.ok(response, 'No hidden or automatic resend is permitted');
        return Response.json(response.body, { status: response.status });
      };
      const store = createAuthenticationFlowStore({ client: createAuthenticationClient(origin),
        callbackURL: `${origin}/sw/sign-in`,
        async acknowledge() { assert.fail('Recovery acknowledgement is outside this test'); },
        async readStatus() { assert.fail('A code request must not establish or inspect a session'); },
      });
      assert.deepEqual(await store.register({ name: 'Synthetic Existing Account', email,
        password: 'Synthetic-Existing-Password-42!', confirmPassword: 'Synthetic-Existing-Password-42!' }, 'sw'), { ok: true });
      assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
      assert.equal(store.getSnapshot().screen, 'email-verification');
      assert.equal(store.getSnapshot().resendAvailableAt, 0);
      assert.deepEqual(await store.resendEmail('sw'), { ok: false, message: 'native.emailCodeDeliveryUnavailable' });
      assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
      assert.equal(store.getSnapshot().resendAvailableAt, 0);
      assert.deepEqual(await store.resendEmail('sw'), { ok: true });
      assert.equal(store.getSnapshot().emailVerification, 'sent');
      const priorCooldown = store.getSnapshot().resendAvailableAt;
      assert.deepEqual(await store.resendEmail('sw'), { ok: false, message: 'native.emailCodeDeliveryUnavailable' });
      assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
      assert.equal(store.getSnapshot().resendAvailableAt, priorCooldown);
      assert.deepEqual(await store.resendEmail('sw'), { ok: true });
      assert.equal(store.getSnapshot().emailVerification, 'sent');
      assert.deepEqual(store.getSnapshot().status, { state: 'signed-out' });
      assert.equal(responses.length, 0);
      assert.deepEqual(requests, ['/api/auth/sign-up/email', ...Array(4).fill('/api/auth/email-otp/send-verification-otp')]);
      assert.equal(JSON.stringify(store.getSnapshot()).includes('Synthetic-Existing-Password'), false);
    } finally { globalThis.fetch = savedFetch; }
  });
});

describe('Synthetic signup fixture', async () => {
  const kitRequire = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
  const { build } = kitRequire('esbuild');
  const demoEmails = ['codex+founder1@placeq.com', 'codex+founder2@placeq.com',
    'codex+user@placeq.com', 'codex+staff@placeq.com'];

  test('synthetic fixture plans require exact unique reserved addresses and cannot admit real demo aliases', () => {
    for (const values of [undefined, [], new Array(1), ['one@example.invalid', 'one@example.invalid'],
      ['one@example.invalid '], ['ONE@example.invalid'], ['one@example.invalid.evil.test'], ['real@example.com'],
      ...demoEmails.map(email => [email])]) {
      assert.throws(() => createSyntheticSignupPlan(values), { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
    }
    assert.throws(() => createSyntheticSignupPlan(() => ['one@example.invalid']),
      { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
    const input = ['one+alias@example.invalid'];
    const plan = createSyntheticSignupPlan(input);
    input.push('unplanned@example.invalid');
    const exposed = plan(); exposed.add('unplanned@example.invalid');
    assert.deepEqual([...plan()], ['one+alias@example.invalid']);
  });

  test('deferred local plans reject before publication, latch once and stay closed after a scope change', () => {
    let values;
    const plan = createSyntheticSignupPlan(() => values, { allowDeferred: true });
    assert.throws(plan, { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
    values = ['second@example.invalid', 'first+alias@example.invalid'];
    assert.deepEqual([...plan()], ['first+alias@example.invalid', 'second@example.invalid']);
    values = [...values].reverse(); // Reordering the same exact scope is harmless.
    assert.equal(plan().has('first+alias@example.invalid'), true);
    values.push('unplanned@example.invalid');
    assert.throws(plan, { code: 'SYNTHETIC_SIGNUP_PLAN_CHANGED' });
    values = ['first+alias@example.invalid', 'second@example.invalid'];
    assert.throws(plan, { code: 'SYNTHETIC_SIGNUP_PLAN_CHANGED' });

    let published = ['one@example.invalid'];
    const withdrawn = createSyntheticSignupPlan(() => published, { allowDeferred: true });
    withdrawn(); published = undefined;
    assert.throws(withdrawn, { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
    published = ['one@example.invalid'];
    assert.throws(withdrawn, { code: 'SYNTHETIC_SIGNUP_PLAN_CHANGED' });
  });

  test('the compiler substitutes only the exact server policy import and keeps other imports on the real guard', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'jambo-signup-policy-compile-'));
    const stateKey = `__jamboSignupPolicy${randomBytes(12).toString('hex')}`;
    t.after(async () => { delete globalThis[stateKey]; await rm(directory, { recursive: true, force: true }); });
    const authDirectory = path.join(directory, 'src/server/authentication');
    await mkdir(authDirectory, { recursive: true });
    const realPolicy = await readFile(path.join(app, 'src/server/authentication/development-signup-policy.ts'), 'utf8');
    await writeFile(path.join(authDirectory, 'development-signup-policy.ts'), realPolicy);
    const entry = "export { requireDevelopmentSignupEmail } from './development-signup-policy';";
    await writeFile(path.join(authDirectory, 'server.ts'), entry);
    await writeFile(path.join(authDirectory, 'another-server.ts'), entry);
    const signupState = globalThis[stateKey] = {
      getPlannedSignupEmails: createSyntheticSignupPlan(['one+alias@example.invalid']), closed: false,
    };
    async function compile(filename) {
      const output = path.join(directory, `${filename}.mjs`);
      const result = await build({ entryPoints: [path.join(authDirectory, filename)], outfile: output,
        bundle: true, format: 'esm', platform: 'node', target: 'node24', metafile: true, logLevel: 'silent',
        plugins: [{ name: 'private-signup-policy', setup(builder) {
          installSyntheticSignupPolicy(builder, { appDirectory: directory, stateKey });
          builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'offline-marker' }));
          builder.onLoad({ filter: /.*/, namespace: 'offline-marker' }, () => ({ contents: '', loader: 'js' }));
          builder.onResolve({ filter: /^better-auth\/api$/ }, () => ({ path: require.resolve('better-auth/api'), external: true }));
        } }] });
      return { module: await import(pathToFileURL(output)), inputs: Object.keys(result.metafile.inputs) };
    }
    const replaced = await compile('server.ts');
    assert(replaced.inputs.some(input => input.startsWith('jambo-private-synthetic-signup:')));
    assert(!replaced.inputs.some(input => input.endsWith('/development-signup-policy.ts')));
    const requireSignup = replaced.module.requireDevelopmentSignupEmail;
    assert.doesNotThrow(() => requireSignup('/sign-up/email', { email: 'ONE+ALIAS@EXAMPLE.INVALID' }));
    const denied = error => error.statusCode === 403 && error.body.code === 'EXACT_SYNTHETIC_SIGNUP_PLAN_REQUIRED';
    for (const email of ['one@example.invalid', 'unplanned@example.invalid', ' one+alias@example.invalid', ...demoEmails]) {
      assert.throws(() => requireSignup('/sign-up/email', { email }), denied);
    }
    // Even a corrupted fixture state must never turn real demo aliases into test identities.
    signupState.getPlannedSignupEmails = () => new Set(demoEmails);
    for (const email of demoEmails) assert.throws(() => requireSignup('/sign-up/email', { email }), denied);
    let deferredEmails;
    signupState.getPlannedSignupEmails = createSyntheticSignupPlan(() => deferredEmails, { allowDeferred: true });
    assert.throws(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }), denied);
    deferredEmails = ['one+alias@example.invalid'];
    assert.doesNotThrow(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }));
    deferredEmails = ['one+alias@example.invalid', 'new@example.invalid'];
    assert.throws(() => requireSignup('/sign-up/email', { email: 'new@example.invalid' }), denied);
    deferredEmails = ['one+alias@example.invalid'];
    assert.throws(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }), denied);
    signupState.getPlannedSignupEmails = createSyntheticSignupPlan(['one+alias@example.invalid']);
    signupState.closed = true;
    assert.throws(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }), denied);
    assert.doesNotThrow(() => requireSignup('/sign-in/email', { email: 'ordinary@example.invalid' }));

    const retained = await compile('another-server.ts');
    assert(!retained.inputs.some(input => input.startsWith('jambo-private-synthetic-signup:')));
    assert(retained.inputs.some(input => input.endsWith('/development-signup-policy.ts')));
    assert.throws(() => retained.module.requireDevelopmentSignupEmail('/sign-up/email', { email: 'one+alias@example.invalid' }),
      error => error.statusCode === 403 && error.body.code === 'DEVELOPMENT_SIGNUP_RESTRICTED');
    assert.doesNotThrow(() => retained.module.requireDevelopmentSignupEmail('/sign-up/email', { email: demoEmails[0] }));
  });
});

describe('Auth continuation', async () => {
  const ts = require('typescript');
  async function compile(file) {
    const result = ts.transpileModule(await readFile(path.join(app, file), 'utf8'), {
      fileName: file, reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    assert.equal(result.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
    return result.outputText;
  }
  function evaluate(source, dependencies) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', source)(loaded, loaded.exports, name => {
      assert(Object.hasOwn(dependencies, name), `Unexpected redirect dependency: ${name}`);
      return dependencies[name];
    });
    return loaded.exports;
  }
  const identifiers = evaluate(await compile('src/lib/route-identifiers.ts'), {});
  const clientRoutes = evaluate(await compile('src/features/tax-filing-cases/client-routes.ts'), {
    '../../lib/route-identifiers': identifiers,
  });
  const continuation = evaluate(await compile('src/features/authentication/continuation.ts'), {
    '../tax-filing-cases/client-routes': clientRoutes,
  });

  describe('Continuation', () => {
    const { readAuthenticationContinuation, withAuthenticationContinuation, authenticationContinuationForPathname, hasSessionEndNotice } = continuation;

    test('same-tab recovery accepts a single flag and never adds a work target to the sign-in URL', () => {
      const { hasClientRecovery, withClientRecovery } = continuation;
      assert.equal(withClientRecovery('/sign-in'), '/sign-in?resume=1');
      assert.equal(withClientRecovery('/sign-in?notice=session-ended'), '/sign-in?notice=session-ended&resume=1');
      assert.equal(hasClientRecovery(new URLSearchParams('resume=1')), true);
      for (const query of ['', 'resume=', 'resume=0', 'resume=2', 'resume=1&resume=1', 'resume=1&resume=0']) {
        assert.equal(hasClientRecovery(new URLSearchParams(query)), false, query);
      }
    });

    test('one exact implemented client or staff destination is accepted', () => {
      for (const destination of ['/dashboard', '/dashboard/intake', '/account', '/account/support', '/staff', '/staff/account',
        '/staff/administration/members', '/staff/administration/invitations',
        '/staff/administration/removal-requests', '/staff/work/conversations', '/staff/work/general-support',
        '/staff/work/conversations/11111111-1111-4111-8111-111111111111',
        '/staff/work/general-support/11111111-1111-4111-8111-111111111111',
        '/account/support/11111111-1111-4111-8111-111111111111']) {
        const parameters = new URLSearchParams({ next: destination });
        assert.equal(readAuthenticationContinuation(parameters), destination);
        assert.equal(readAuthenticationContinuation(new URLSearchParams(parameters.toString())), destination);
        assert.equal(authenticationContinuationForPathname(destination), destination);
      }
    });

    test('missing, empty and duplicated next values provide no continuation', () => {
      for (const query of ['', 'next=', 'next=/staff&next=/staff', 'next=/account&next=/staff',
        'next=&next=/account', 'next=/account&n%65xt=/staff']) {
        assert.equal(readAuthenticationContinuation(new URLSearchParams(query)), null, query);
      }
    });

    test('client case conversation continuation preserves one exact version-four destination', () => {
      for (const id of ['11111111-1111-4111-8111-111111111111', 'ABCDEFAB-1234-4ABC-A123-ABCDEFABCDEF']) {
        const destination = `/dashboard/tax-filing-cases/${id.toLowerCase()}/conversation`;
        const legacy = `/account/tax-filing-cases/${id}/conversation`;
        const intake = `/dashboard/tax-filing-cases/${id}/intake`;
        assert.equal(authenticationContinuationForPathname(legacy), destination);
        assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: legacy })), destination);
        assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: intake })), intake.toLowerCase());
        assert.equal(authenticationContinuationForPathname('/account/intake'), '/dashboard/intake');
        for (const locale of ['en', 'sw']) {
          const link = withAuthenticationContinuation(`/${locale}/sign-in`, destination);
          assert.equal(new URL(link, 'https://example.invalid').searchParams.get('next'), destination);
        }
        for (const suffix of ['/', '/extra', '?role=admin', '#private', '\n', '\r', '\u2028', '\u2029']) {
          for (const pathname of [destination, legacy, intake]) {
            assert.equal(authenticationContinuationForPathname(pathname + suffix), null, JSON.stringify(suffix));
          }
        }
        assert.equal(readAuthenticationContinuation(new URLSearchParams(`next=${encodeURIComponent(destination)}&next=${encodeURIComponent(destination)}`)), null);
        for (const prefix of ['/en', '/sw', 'https://example.invalid', '/..']) {
          assert.equal(authenticationContinuationForPathname(prefix + destination), null);
        }
      }
    });

    test('client case continuation rejects invalid identifiers and encoded or partial paths', () => {
      for (const id of ['', 'not-a-case', '11111111-1111-3111-8111-111111111111',
        '11111111-1111-4111-7111-111111111111', '%31%31%31%31%31%31%31%31-1111-4111-8111-111111111111']) {
        assert.equal(authenticationContinuationForPathname(`/account/tax-filing-cases/${id}/conversation`), null);
        assert.equal(authenticationContinuationForPathname(`/dashboard/tax-filing-cases/${id}/conversation`), null);
        assert.equal(authenticationContinuationForPathname(`/dashboard/tax-filing-cases/${id}/intake`), null);
      }
      for (const value of ['/account/tax-filing-cases', '/account/tax-filing-cases/11111111-1111-4111-8111-111111111111',
        '/ACCOUNT/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation',
        '/account/tax-filing-cases/../conversation', '//foreign.invalid/account/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation',
        '%2Faccount%2Ftax-filing-cases%2F11111111-1111-4111-8111-111111111111%2Fconversation']) {
        assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: value })), null, value);
      }
    });

    test('absolute, protocol-relative, prefixed and partial routes cannot become navigation', () => {
      for (const next of ['https://foreign.invalid/account', 'https://jambofinance.com/account',
        '//foreign.invalid/account', '///staff', 'javascript:alert(1)', 'data:text/html,private',
        'account', '/account/', '/ACCOUNT', '/en/account', '/sw/staff', '/account/intake/extra',
        '/staff/account/extra', '/staff-account', '/staff?role=admin', '/account#details',
        '/staff/../account', '/account;private', '/\\foreign.invalid', '\\staff',
        ' /account', '/account ', '/account\n', '/staff\t', '/account\u0000']) {
        assert.equal(readAuthenticationContinuation(new URLSearchParams({ next })), null, JSON.stringify(next));
      }
    });

    test('unknown staff pages, invalid case IDs and encoded nested destinations remain rejected', () => {
      for (const destination of ['/staff/administration', '/staff/private',
        '/staff/work/conversations/not-a-case', '/staff/work/conversations/11111111-1111-4111-8111-111111111111/extra',
        '/staff/work/conversations/11111111-1111-4111-8111-111111111111?email=private',
        '/staff/work/conversations/%31%31%31%31%31%31%31%31-1111-4111-8111-111111111111']) {
        assert.equal(authenticationContinuationForPathname(destination), null, destination);
      }
    });

    test('only one exact session-end notice is consumed', () => {
      assert.equal(hasSessionEndNotice(new URLSearchParams('notice=session-ended')), true);
      for (const query of ['', 'notice=', 'notice=expired', 'notice=session-ended&notice=session-ended',
        'notice=session-ended&notice=other', 'notice=%2573ession-ended']) {
        assert.equal(hasSessionEndNotice(new URLSearchParams(query)), false, query);
      }
    });

    test('support continuations accept only exact implemented ticket destinations', () => {
      for (const prefix of ['/staff/work/general-support', '/account/support']) {
        for (const suffix of ['/', '/new', '/not-a-ticket', '/11111111-1111-4111-8111-111111111111/extra',
          '/11111111-1111-4111-8111-111111111111?email=private',
          '/%31%31%31%31%31%31%31%31-1111-4111-8111-111111111111', '/..', '#private']) {
          assert.equal(authenticationContinuationForPathname(prefix + suffix), null);
        }
      }
    });

    test('legacy dynamic destinations retain their existing UUID rules and reject trailing controls', () => {
      for (const prefix of ['/staff/work/conversations', '/staff/work/general-support', '/account/support']) {
        for (const id of ['11111111-1111-4111-8111-111111111111',
          '11111111-1111-3111-7111-111111111111', 'ABCDEFAB-1234-4ABC-A123-ABCDEFABCDEF']) {
          const destination = `${prefix}/${id}`;
          assert.equal(authenticationContinuationForPathname(destination), destination);
          assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: destination })), destination);
          for (const suffix of ['\n', '\r', '\r\n', '\u2028', '\u2029', '\u0000']) {
            const malformed = destination + suffix;
            const parameters = new URLSearchParams({ next: malformed });
            const description = JSON.stringify(malformed);
            assert.equal(authenticationContinuationForPathname(malformed), null, description);
            assert.equal(readAuthenticationContinuation(parameters), null, description);
            assert.equal(readAuthenticationContinuation(new URLSearchParams(parameters.toString())), null, description);
          }
        }
      }
    });

    test('legacy dynamic next values reject encoded and nested-encoded line endings', () => {
      for (const prefix of ['/staff/work/conversations', '/staff/work/general-support', '/account/support']) {
        const destination = `${prefix}/11111111-1111-4111-8111-111111111111`;
        const encodedDestination = encodeURIComponent(destination);
        assert.equal(readAuthenticationContinuation(new URLSearchParams(`next=${encodedDestination}`)), destination);
        for (const encodedEnding of ['%0A', '%0D', '%0D%0A', '%E2%80%A8', '%E2%80%A9', '%00']) {
          const doubleEncodedEnding = encodedEnding.replaceAll('%', '%25');
          for (const query of [`next=${encodedDestination}${encodedEnding}`, `next=${encodedDestination}${doubleEncodedEnding}`]) {
            assert.equal(readAuthenticationContinuation(new URLSearchParams(query)), null, query);
          }
        }
      }
    });

    test('encoded slashes, controls and nested encoding cannot escape exact destination matching', () => {
      for (const query of ['next=%2F%2Fforeign.invalid', 'next=%5C%5Cforeign.invalid',
        'next=%252Fstaff', 'next=%252F%252Fforeign.invalid', 'next=%2Fstaff%3Frole%3Dadmin',
        'next=%2Faccount%23details', 'next=%2Fstaff%0A', 'next=%2Faccount%00',
        'next=%2Fstaff%2F..%2Faccount', 'next=%2Fstaff%252Faccount']) {
        assert.equal(readAuthenticationContinuation(new URLSearchParams(query)), null, query);
      }
    });

    test('only the validated continuation is copied into normal Auth navigation', () => {
      const incoming = new URLSearchParams('next=%2Fstaff%2Faccount&token=reset-secret&invitation=invite-secret&email=private');
      const continuation = readAuthenticationContinuation(incoming);
      assert.equal(withAuthenticationContinuation('/sign-in', continuation), '/sign-in?next=%2Fstaff%2Faccount');
      assert.equal(withAuthenticationContinuation('/setup-authenticator', continuation),
        '/setup-authenticator?next=%2Fstaff%2Faccount');
      assert.equal(withAuthenticationContinuation('/sign-in', null), '/sign-in');
    });

    test('legacy verification callbacks retain the fixed return instruction and safe next only', () => {
      const continuation = readAuthenticationContinuation(new URLSearchParams({ next: '/staff' }));
      for (const locale of ['en', 'sw']) {
        const destination = withAuthenticationContinuation(`/${locale}/verify-email?onboarding=sign-in`, continuation);
        const parsed = new URL(destination, 'https://fixture.example.test');
        assert.equal(parsed.pathname, `/${locale}/verify-email`);
        assert.deepEqual([...parsed.searchParams], [['onboarding', 'sign-in'], ['next', '/staff']]);
      }
    });
  });

  describe('Legacy setup redirect', async () => {
    const page = evaluate(await compile('src/app/[locale]/(authentication)/setup-complete/page.tsx'), {
      'next-intl': { hasLocale: require('next-intl').hasLocale },
      'next/navigation': {
        redirect(destination) { throw Object.assign(new Error('redirect'), { destination }); },
        notFound() { throw new Error('not-found'); },
      },
      '@/features/authentication/continuation': continuation,
      '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
    }).default;

    test('old completion bookmarks redirect to the localized Dashboard without rendering a summary', async () => {
      for (const locale of ['en', 'sw']) {
        await assert.rejects(page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({}) }),
          error => error.destination === `/${locale}/dashboard`);
      }
    });

    test('legacy completion entry preserves only one supported continuation', async () => {
      for (const locale of ['en', 'sw']) {
        for (const [next, destination] of [
          ['/account/intake', '/dashboard/intake'],
          ['/staff/account', '/staff/account'],
          ['/account/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation',
            '/dashboard/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation'],
        ]) {
          await assert.rejects(page({ params: Promise.resolve({ locale }),
            searchParams: Promise.resolve({ next, token: 'synthetic-private', email: 'synthetic@example.invalid' }) }),
          error => error.destination === `/${locale}${destination}`);
        }
        for (const next of [['/account', '/staff'], 'https://foreign.invalid', '//foreign.invalid',
          '/staff?role=admin', '%2Fstaff', '/staff\n']) {
          await assert.rejects(page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ next }) }),
            error => error.destination === `/${locale}/dashboard`);
        }
      }
    });

    test('unsupported locale cannot become part of a completion redirect', async () => {
      await assert.rejects(page({ params: Promise.resolve({ locale: 'invalid' }), searchParams: Promise.resolve({}) }),
        { message: 'not-found' });
    });
  });

  describe('Legacy client work routes', async () => {
    const dependencies = {
      'next-intl': { hasLocale: require('next-intl').hasLocale },
      'next/navigation': {
        redirect(destination) { throw Object.assign(new Error('redirect'), { destination }); },
        notFound() { throw new Error('not-found'); },
      },
      '@/features/tax-filing-cases/client-routes': clientRoutes,
      '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
      '@/lib/route-identifiers': identifiers,
    };
    const intake = evaluate(await compile('src/app/[locale]/(client)/account/intake/page.tsx'), dependencies).default;
    const conversation = evaluate(await compile(
      'src/app/[locale]/(client)/account/tax-filing-cases/[caseId]/conversation/page.tsx'), dependencies).default;

    test('old localized Intake and conversation bookmarks lead to the corresponding Dashboard routes', async () => {
      const caseId = 'ABCDEFAB-1234-4ABC-A123-ABCDEFABCDEF';
      for (const locale of ['en', 'sw']) {
        await assert.rejects(intake({ params: Promise.resolve({ locale }) }),
          error => error.destination === `/${locale}${clientRoutes.clientIntakePath}`);
        await assert.rejects(conversation({ params: Promise.resolve({ locale, caseId }) }),
          error => error.destination === `/${locale}${clientRoutes.clientCaseConversationPath(caseId)}`);
        await assert.rejects(conversation({ params: Promise.resolve({ locale, caseId: caseId + '\n' }) }),
          { message: 'not-found' });
      }
      await assert.rejects(intake({ params: Promise.resolve({ locale: '../sign-in' }) }), { message: 'not-found' });
    });
  });
});

describe('Routed authentication', async () => {
  describe('Route provider', async () => {
    const jsxRuntime = require('react/jsx-runtime');

    async function compiled(relative) {
      const source = await readFile(path.join(app, relative), 'utf8');
      return typescript.transpileModule(source, { fileName: relative, compilerOptions: {
        module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
        jsx: typescript.JsxEmit.ReactJSX,
      } }).outputText;
    }
    function evaluate(source, dependencies, window = {}, BroadcastChannel = undefined) {
      const loaded = { exports: {} };
      new Function('module', 'exports', 'require', 'window', 'BroadcastChannel', source)(loaded, loaded.exports, name => {
        assert.ok(Object.hasOwn(dependencies, name), `Unexpected route dependency: ${name}`);
        return dependencies[name];
      }, window, BroadcastChannel);
      return loaded.exports;
    }

    const identifiers = evaluate(await compiled('src/lib/route-identifiers.ts'), {});
    const clientRoutes = evaluate(await compiled('src/features/tax-filing-cases/client-routes.ts'), {
      '../../lib/route-identifiers': identifiers,
    });
    const continuation = evaluate(await compiled('src/features/authentication/continuation.ts'), {
      '../tax-filing-cases/client-routes': clientRoutes,
    });
    const recoverySource = await compiled('src/features/authentication/client-session-recovery.ts');
    const reauthenticationState = evaluate(await compiled('src/features/authentication/reauthentication-state.ts'), {});
    const setup = evaluate(await compiled('src/features/authentication/setup-state.ts'), {});
    const routes = evaluate(await compiled('src/features/authentication/routes.ts'), { './setup-state': setup });
    const reset = evaluate(await compiled('src/features/authentication/password-reset-state.ts'), {});
    const replacement = evaluate(await compiled('src/features/authentication/authenticator-replacement-contract.ts'), {});
    const sessionController = evaluate(await compiled('src/features/staff-session/controller.ts'), {});
    const sessionChangeSource = await compiled('src/features/authentication/session-change.ts');
    const routeSource = await compiled('src/features/authentication/route-content.tsx');
    const selectorSource = await compiled('src/components/navigation/language-selector.tsx');
    const experienceSource = await compiled('src/features/authentication/authentication-flow.tsx');
    const FormSkeleton = () => null;

    function fixture({ pathname = '/sign-in', search = '', locale = 'en', broadcast = 'available' } = {}) {
      const state = { pathname, search, locale,
        native: { screen: 'sign-in', loading: false, busy: false, unavailable: false, logoutUnconfirmed: false } };
      const calls = [];
      const effects = [];
      const channels = [];
      const sequence = [];
      const toasts = [];
      const storage = new Map();
      const recovery = evaluate(recoverySource, { './continuation': continuation, '../../lib/route-identifiers': identifiers,
        '../tax-filing-cases/client-routes': clientRoutes }, {
        sessionStorage: {
          getItem: key => storage.get(key) ?? null,
          setItem: (key, value) => storage.set(key, value),
          removeItem: key => storage.delete(key),
        },
      });
      class HintChannel {
        constructor(name) {
          sequence.push(['open', name]);
          if (broadcast === 'constructor-error') throw new Error('Synthetic channel unavailable.');
          this.state = { name, messages: [], closed: false };
          channels.push(this.state);
        }
        postMessage(message) {
          sequence.push(['post', message]);
          if (broadcast === 'post-error') throw new Error('Synthetic post failure.');
          this.state.messages.push(message);
        }
        close() {
          sequence.push(['close']);
          this.state.closed = true;
          if (broadcast === 'close-error') throw new Error('Synthetic close failure.');
        }
      }
      const router = {
        push(destination) {
          sequence.push(['navigate', destination]);
          calls.push({ method: 'push', destination, locale: state.locale });
        },
        replace(destination, options) {
          calls.push({ method: 'replace', destination, options, locale: options?.locale ?? state.locale });
          const url = new URL(destination, 'https://fixture.example.test');
          state.pathname = url.pathname;
          state.search = url.search;
          if (options?.locale) state.locale = options.locale;
        },
      };
      const FlowProvider = () => null;
      const dependencies = {
        'react/jsx-runtime': jsxRuntime,
        react: { useEffect(effect) { effects.push(effect); }, useLayoutEffect() {} },
        'next-intl': { NextIntlClientProvider: () => null, useTranslations: () => key => key },
        'next/navigation': { useSearchParams: () => new URLSearchParams(state.search) },
        '@/localization/navigation': { usePathname: () => state.pathname, useRouter: () => router },
        '@/components/feedback/toast': { useToast: () => ({ toast: input => { toasts.push(input); return input.id; } }) },
        './session-change': evaluate(sessionChangeSource, { '@/features/staff-session/controller': sessionController },
          {}, broadcast === 'missing' ? undefined : HintChannel),
        './flow-context': { useAuthenticationFlow: () => ({ native: state.native }) },
        './authentication-flow': { AuthenticationContent: () => null },
        './flow-provider': { AuthenticationFlowProvider: FlowProvider },
        './form-skeleton': { AuthenticationFormSkeleton: FormSkeleton },
        './routes': routes,
        './password-reset-state': reset,
        './authenticator-replacement-contract': replacement,
        './continuation': continuation,
        './client-session-recovery': recovery,
        './reauthentication-state': reauthenticationState,
        '@/features/general-support/sign-in-entry': { GeneralSupportSignInEntry: () => null },
      };
      const loaded = evaluate(routeSource, dependencies, {}, broadcast === 'missing' ? undefined : HintChannel);
      const messages = { common: {}, pages: { 'email-verification': {} } };
      function provider() {
        return loaded.AuthenticationRouteProvider({ origin: 'https://fixture.example.test', locale: state.locale, children: 'route-child',
          sessionEndedNotice: { title: 'Session ended', body: 'Sign in again.' } });
      }
      function navigate() {
        const content = loaded.AuthenticationRouteContent({ locale: state.locale, messages });
        const navigation = content.props.children[0];
        navigation.type(navigation.props);
        for (const effect of effects.splice(0)) effect();
      }
      function switchLocale(locale) {
        const selector = evaluate(selectorSource, {
          'react/jsx-runtime': jsxRuntime,
          'next-intl': { hasLocale: (locales, value) => locales.includes(value) },
          '@/localization/navigation': dependencies['@/localization/navigation'],
          '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
        }, { location: { search: state.search } });
        // Execute the actual selector with its existing query-preservation setting.
        const element = selector.LanguageSelector({ currentLocale: state.locale, label: 'Language', className: '', preserveSearchParams: true });
        element.props.children[0].props.onChange({ target: { value: locale } });
      }
      return { state, calls, channels, sequence, toasts, provider, navigate, switchLocale, FlowProvider, dependencies, messages, recovery, storage,
        flushEffects() { for (const effect of effects.splice(0)) effect(); } };
    }

    test('session-end arrival forces fresh sign-in, shows a shared toast and consumes only the notice', () => {
      for (const locale of ['en', 'sw']) {
        const f = fixture({ locale, search: 'notice=session-ended&next=%2Faccount%2Fintake&token=private' });
        const provider = f.provider();
        assert.equal(provider.props.reauthenticationKey, 'session-ended');
        assert.equal(provider.props.completeExistingSession, true);
        f.flushEffects();
        assert.deepEqual(f.toasts, [{ id: 'session-ended', title: 'Session ended', description: 'Sign in again.' }]);
        assert.equal(f.calls[0].destination, '/sign-in?next=%2Fdashboard%2Fintake');
        assert.equal(f.calls[0].locale, locale);
        f.provider(); f.flushEffects();
        assert.equal(f.toasts.length, 1, 'A consumed notice cannot reappear on rerender.');
      }
    });

    test('unknown, repeated or reset-page notices do not force expiry or show a toast', () => {
      for (const [pathname, search] of [['/sign-in', 'notice=other'],
        ['/sign-in', 'notice=session-ended&notice=session-ended'], ['/reset-password', 'notice=session-ended&token=private']]) {
        const f = fixture({ pathname, search });
        const provider = f.provider();
        f.flushEffects();
        assert.equal(provider.props?.reauthenticationKey, undefined);
        assert.deepEqual(f.toasts, []);
        assert.deepEqual(f.calls, []);
      }
    });

    test('routed Auth completion uses the locale-aware Dashboard by default', () => {
      for (const locale of ['en', 'sw']) {
        const f = fixture({ locale });
        const provider = f.provider();
        assert.equal(provider.type, f.FlowProvider);
        provider.props.onComplete({ state: 'authenticated' });
        assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard', locale }]);
      }
    });

    test('same-tab recovery reaches only the previous viewer’s selected work after strong sign-in', () => {
      const draftId = '11111111-1111-4111-8111-111111111111';
      const pathname = clientRoutes.clientCaseIntakePath(draftId);
      for (const [viewer, factorMethod, expected] of [
        ['client-a', 'passkey', pathname],
        ['client-b', 'totp', '/dashboard'],
        ['client-a', 'recovery-code', '/dashboard'],
      ]) {
        const f = fixture({ locale: 'sw', search: 'notice=session-ended&resume=1&next=/account&token=private' });
        assert.equal(f.recovery.rememberClientRecovery({ pathname, draftId, viewerUserId: 'client-a' }), true);
        const provider = f.provider();
        assert.equal(provider.props.verificationReturnPath, '/sw/verify-email?onboarding=sign-in&resume=1');
        assert.equal(provider.props.reauthenticationKey, 'session-ended');
        assert.equal(f.recovery.readAdmittedClientRecovery(pathname, 'client-a'), null);
        f.flushEffects();
        assert.equal(f.calls[0].destination, '/sign-in?resume=1');
        f.state.native.screen = 'challenge';
        f.navigate();
        assert.deepEqual([...new URLSearchParams(f.state.search)], [['resume', '1']]);
        f.provider().props.onComplete({ state: 'authenticated', setupComplete: true,
          account: { id: viewer }, session: { id: 'fresh-native-session', factorMethod } });
        assert.deepEqual(f.calls.at(-1), { method: 'push', destination: expected, locale: 'sw' });
        const admitted = f.recovery.readAdmittedClientRecovery(pathname, 'client-a');
        if (expected === pathname) {
          assert.equal(admitted.draftId, draftId);
          assert.equal(f.recovery.readAdmittedClientRecovery(pathname, 'client-b'), null);
          assert.deepEqual(Object.keys(JSON.parse([...f.storage.values()][0])).sort(),
            ['draftId', 'expiresAt', 'pathname', 'state', 'viewerUserId'].sort());
          f.recovery.clearClientRecovery(admitted);
        } else assert.equal(admitted, null);
        assert.equal(f.storage.size, 0);
      }
    });

    test('stored legacy recovery preserves the selected draft and rejects a mismatched exact case', () => {
      const draftId = '11111111-1111-4111-8111-111111111111';
      const f = fixture({ search: 'resume=1', locale: 'sw' });
      const pathname = clientRoutes.clientCaseIntakePath(draftId);
      const viewerUserId = 'client-a';
      assert.equal(f.recovery.rememberClientRecovery({ pathname, viewerUserId }), true);
      const [key, encoded] = [...f.storage.entries()][0];
      f.storage.set(key, JSON.stringify({ ...JSON.parse(encoded), pathname: '/account/intake' }));
      assert.equal(f.recovery.completeClientRecovery(viewerUserId), '/dashboard/intake');
      assert.equal(f.recovery.readAdmittedClientRecovery('/dashboard/intake', viewerUserId)?.draftId, draftId);
      assert.equal(f.recovery.rememberClientRecovery({ pathname, viewerUserId,
        draftId: '22222222-2222-4222-8222-222222222222' }), false);
      assert.equal(f.storage.size, 0);
    });

    test('missing, malformed and expired same-tab return targets fall back to Dashboard', () => {
      for (const scenario of ['missing', 'malformed', 'expired', 'invalid path', 'invalid draft']) {
        const f = fixture({ search: 'resume=1&next=/account/intake' });
        assert.equal(f.recovery.rememberClientRecovery({ pathname: '/account/intake',
          viewerUserId: 'client-a', draftId: '11111111-1111-4111-8111-111111111111' }), true);
        const [key, encoded] = [...f.storage.entries()][0];
        const record = JSON.parse(encoded);
        if (scenario === 'missing') f.storage.delete(key);
        if (scenario === 'malformed') f.storage.set(key, '{');
        if (scenario === 'expired') f.storage.set(key, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }));
        if (scenario === 'invalid path') f.storage.set(key, JSON.stringify({ ...record, pathname: '/account' }));
        if (scenario === 'invalid draft') f.storage.set(key, JSON.stringify({ ...record, draftId: 'another-draft' }));
        f.provider().props.onComplete({ state: 'authenticated', setupComplete: true,
          account: { id: 'client-a' }, session: { id: 'fresh-native-session', factorMethod: 'totp' } });
        assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard', locale: 'en' }], scenario);
        assert.equal(f.storage.size, 0, scenario);
      }
    });

    test('terminal setup state does not navigate through the retired summary page', () => {
      for (const locale of ['en', 'sw']) {
        const f = fixture({ pathname: '/setup-passkey', locale, search: 'next=/account/intake' });
        f.state.native.screen = 'setup-complete';
        f.navigate();
        assert.deepEqual(f.calls, []);
        f.provider().props.onComplete({ state: 'authenticated' });
        assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard/intake', locale }]);
      }
    });

    test('routed completion publishes one fact-free session hint and closes its channel before navigating', () => {
      const f = fixture({ search: '?next=/staff/account' });
      const provider = f.provider();
      assert.deepEqual(f.channels, [], 'Rendering cannot announce a successful session transition.');
      provider.props.onComplete({ state: 'authenticated', account: { id: 'private-account' }, session: { id: 'private-session' } });
      assert.deepEqual(f.sequence, [['open', sessionController.sessionChangeChannel], ['post', 'changed'],
        ['close'], ['navigate', '/staff/account']]);
      assert.deepEqual(f.channels, [{ name: sessionController.sessionChangeChannel, messages: ['changed'], closed: true }]);
    });

    test('missing or failed broadcast support does not block successful routed completion', () => {
      for (const broadcast of ['missing', 'constructor-error', 'post-error', 'close-error']) {
        const f = fixture({ broadcast });
        f.provider().props.onComplete({ state: 'authenticated' });
        assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard', locale: 'en' }], broadcast);
        if (broadcast === 'post-error') assert.equal(f.channels[0].closed, true);
      }
    });

    test('a session-change notification reaches the peer without refreshing its source', { timeout: 2000 }, async () => {
      const { connectSessionChanges } = evaluate(sessionChangeSource, { '@/features/staff-session/controller': sessionController },
        {}, BroadcastChannel);
      const received = Promise.withResolvers();
      const answered = Promise.withResolvers();
      let sourceReads = 0;
      const source = connectSessionChanges(() => { sourceReads++; answered.resolve(); });
      const peer = connectSessionChanges(() => received.resolve());
      try {
        source.notify();
        await received.promise;
        peer.notify();
        await answered.promise;
        assert.equal(sourceReads, 1, 'Only the peer broadcast triggers the source to reread.');
      } finally {
        source.close();
        peer.close();
      }
    });

    test('each selected internal continuation is used only after routed Auth completion', () => {
      for (const next of ['/account', '/staff', '/staff/account']) {
        const f = fixture({ search: new URLSearchParams({ next }).toString() });
        const provider = f.provider();
        assert.deepEqual(f.calls, [], 'A continuation alone must not redirect or authorize access.');
        provider.props.onComplete({ state: 'authenticated' });
        assert.equal(f.calls[0].destination, next);
        const callback = new URL(provider.props.verificationReturnPath, 'https://fixture.example.test');
        assert.deepEqual([...callback.searchParams], [['onboarding', 'sign-in'], ['next', next]]);
      }
    });

    test('invalid or duplicate continuation input falls back to Dashboard without copying other query values', () => {
      for (const search of ['next=https://foreign.invalid', 'next=/staff&next=/account',
        'next=%252Fstaff', 'next=/staff?role=admin', 'token=reset-private&invitation=invite-private']) {
        const f = fixture({ search });
        const provider = f.provider();
        provider.props.onComplete({ state: 'authenticated' });
        assert.equal(f.calls[0].destination, '/dashboard');
        assert.equal(provider.props.verificationReturnPath, '/en/verify-email?onboarding=sign-in');
      }
    });

    test('normal Auth transitions preserve only the selected continuation across all routed screens', () => {
      const f = fixture({ pathname: '/register', search: 'next=%2Fstaff%2Faccount&token=private&invitation=private' });
      for (const screen of ['email-verification', 'sign-in', 'challenge', 'authenticator-setup', 'recovery-codes', 'passkey-setup']) {
        f.state.native.screen = screen;
        f.navigate();
        assert.equal(f.state.pathname, routes.authenticationRoutes[screen]);
        assert.deepEqual([...new URLSearchParams(f.state.search)], [['next', '/staff/account']]);
      }
      const provider = f.provider();
      assert.equal(provider.props.refreshOncePerReturn, true);
      assert.deepEqual(f.channels, [], 'Screen transitions cannot announce a completed sign-in.');
      provider.props.onComplete({ state: 'authenticated' });
      assert.equal(f.calls.at(-1).destination, '/staff/account');
    });

    test('pending, unavailable or unconfirmed logout states cannot navigate to another screen', () => {
      for (const key of ['loading', 'busy', 'unavailable', 'logoutUnconfirmed']) {
        const f = fixture({ pathname: '/register', search: 'next=/staff' });
        f.state.native[key] = true;
        f.navigate();
        assert.deepEqual(f.calls, [], key);
      }
    });

    test('the existing Auth language selector retains a safe continuation through a locale switch', () => {
      const f = fixture({ pathname: '/challenge', search: '?next=%2Fstaff&onboarding=sign-in' });
      f.switchLocale('sw');
      assert.equal(f.state.locale, 'sw');
      assert.equal(new URLSearchParams(f.state.search).get('next'), '/staff');
      const provider = f.provider();
      assert.equal(provider.props.verificationReturnPath, '/sw/verify-email?onboarding=sign-in&next=%2Fstaff');
      provider.props.onComplete({ state: 'authenticated' });
      assert.deepEqual(f.calls.at(-1), { method: 'push', destination: '/staff', locale: 'sw' });
    });

    test('duplicate continuation values remain rejected after switching language', () => {
      const f = fixture({ search: '?next=/staff&next=/account' });
      f.switchLocale('sw');
      assert.deepEqual(new URLSearchParams(f.state.search).getAll('next'), ['/staff', '/account']);
      const provider = f.provider();
      provider.props.onComplete({ state: 'authenticated' });
      assert.deepEqual(f.calls.at(-1), { method: 'push', destination: '/dashboard', locale: 'sw' });
      assert.equal(provider.props.verificationReturnPath, '/sw/verify-email?onboarding=sign-in');
    });

    test('password reset and authenticator replacement keep their independent children', () => {
      for (const pathname of ['/forgot-password', '/reset-password', '/replace-authenticator']) {
        const f = fixture({ pathname, search: 'next=/staff&token=reset-private' });
        assert.equal(f.provider(), 'route-child');
        assert.deepEqual(f.calls, []);
      }
    });

    test('embedded AuthenticationFlow keeps its host completion callback', () => {
      const f = fixture();
      const hostComplete = () => 'host-owned';
      const embedded = evaluate(experienceSource, {
        ...f.dependencies,
        '@/components/controls/button': { Button: () => null },
        './screens': { OnboardingScreenContent: () => null },
      });
      const element = embedded.AuthenticationFlow({ locale: 'en', origin: 'https://fixture.example.test',
        messages: f.messages, onComplete: hostComplete });
      assert.equal(element.props.onComplete, hostComplete);
      assert.equal(element.props.onComplete(), 'host-owned');
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.channels, []);
    });

    test('only routed completion conceals the retired summary; embedded hosts keep explicit confirmation', () => {
      const f = fixture();
      f.state.native = { ...f.state.native, screen: 'setup-complete', busy: false,
        status: { state: 'authenticated', account: { id: 'synthetic-account' }, session: { id: 'synthetic-session' } } };
      const Panel = () => null;
      const embedded = evaluate(experienceSource, {
        ...f.dependencies,
        react: { ...f.dependencies.react, useState: value => [value, () => {}], useRef: value => ({ current: value }) },
        '@/components/controls/button': { Button: () => null },
        './screens': { OnboardingScreenContent: Panel },
      });
      const automatic = embedded.AuthenticationContent({ locale: 'en', messages: f.messages, completeAutomatically: true });
      assert.equal(automatic.type, FormSkeleton);
      const confirmation = embedded.AuthenticationContent({ locale: 'en', messages: f.messages });
      assert.equal(confirmation.props.children.props.children[0].type, Panel,
        'An existing Staff invitation cannot be silently accepted or left without its explicit action.');
      assert.deepEqual(f.calls, []);
    });

    test('initial account checks use the same form skeleton on pages and in the compact sign-in dialog', () => {
      const f = fixture();
      f.state.native = { ...f.state.native, loading: true };
      const { AuthenticationContent } = evaluate(experienceSource, {
        ...f.dependencies,
        react: { ...f.dependencies.react, useState: value => [value, () => {}], useRef: value => ({ current: value }) },
        '@/components/controls/button': { Button: () => null },
        './screens': { OnboardingScreenContent: () => null },
      });
      for (const [presentation, showHeading] of [['page', true], ['dialog', false]]) {
        const pending = AuthenticationContent({ locale: 'en', messages: f.messages, presentation });
        assert.equal(pending.props.children.type, FormSkeleton);
        assert.deepEqual(pending.props.children.props, { fields: 2, showHeading, status: 'native.checkingSetup' });
      }
    });

    test('reauthentication challenge presentation keeps its form identity across old-cookie foreground reads', () => {
      const f = fixture(), Panel = () => null;
      const embedded = evaluate(experienceSource, {
        ...f.dependencies,
        react: { ...f.dependencies.react, useState: value => [value, () => {}], useRef: value => ({ current: value }) },
        '@/components/controls/button': { Button: () => null },
        './screens': { OnboardingScreenContent: Panel },
      });
      const panel = () => embedded.AuthenticationContent({ locale: 'en', messages: f.messages, presentation: 'dialog' })
        .props.children.props.children[0];
      f.state.native = { ...f.state.native, screen: 'challenge', reauthenticating: true,
        status: { state: 'signed-out' } };
      const pending = panel();
      f.state.native = { ...f.state.native, status: { state: 'authenticated',
        account: { id: 'synthetic-account' }, session: { id: 'old-cookie-session' } } };
      const foreground = panel();
      assert.equal(foreground.type, pending.type);
      assert.equal(foreground.key, pending.key, 'Refreshing the old cookie must not erase the typed factor code.');
      f.state.native = { ...f.state.native, challengePending: false };
      assert.equal(panel().key, pending.key, 'Native rejection guidance remains on the same form.');
      f.state.native = { ...f.state.native, reauthenticating: false };
      const ordinary = panel();
      assert.notEqual(ordinary.key, pending.key);
      f.state.native = { ...f.state.native, status: { state: 'signed-out' } };
      assert.notEqual(panel().key, ordinary.key, 'Ordinary non-reauthentication screens retain session-bound identity.');
    });
  });

  describe('Page origin', async () => {
    const ts = typescript;
    const source = await readFile(path.join(app, 'src/features/authentication/page-origin.ts'), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    } }).outputText;

    function fixture() {
      const state = { origin: undefined, reads: 0 };
      let release;
      const connection = new Promise(resolve => { release = resolve; });
      const dependencies = {
        'server-only': {},
        'next/server': { connection: () => connection },
        'next/navigation': { notFound() { throw new Error('NEXT_NOT_FOUND'); } },
        '@/configuration/authentication-access': {
          getAuthenticationOrigin() { state.reads++; return state.origin; },
        },
      };
      const loaded = { exports: {} };
      new Function('require', 'exports', 'module', compiled)(name => {
        assert(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
        return dependencies[name];
      }, loaded.exports, loaded);
      return { state, release, requireOrigin: loaded.exports.requireOnboardingOrigin };
    }

    test('onboarding waits for a request before reading the current runtime origin', async () => {
      const f = fixture();
      const pending = f.requireOrigin();
      assert.equal(f.state.reads, 0);
      f.state.origin = 'https://jambofinance.com';
      f.release();
      assert.equal(await pending, f.state.origin);
      assert.equal(f.state.reads, 1);
    });

    test('a missing runtime origin closes onboarding after request-time resolution', async () => {
      const f = fixture();
      const pending = f.requireOrigin();
      assert.equal(f.state.reads, 0);
      f.release();
      await assert.rejects(pending, { message: 'NEXT_NOT_FOUND' });
      assert.equal(f.state.reads, 1);
    });
  });

  describe('Sign-in completion', async () => {
    const source = typescript.transpileModule(await readFile(path.join(app,
      'src/features/authentication/flow-provider.tsx'), 'utf8'), {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
        jsx: typescript.JsxEmit.ReactJSX },
    }).outputText;

    function authenticated(sessionId = 'current-session', setupComplete = true) {
      return { state: 'authenticated', account: { id: 'current-account', email: 'synthetic@example.invalid', emailVerified: true },
        session: { id: sessionId, factorMethod: 'totp' }, authenticator: 'verified',
        recoveryCodesVersion: '11111111-1111-4111-8111-111111111111',
        recoveryCodesAcknowledgedVersion: setupComplete ? '11111111-1111-4111-8111-111111111111' : null,
        hasPasskey: false, setupComplete };
    }

    function fixture({ status = { state: 'signed-out' }, completeExistingSession = false, reauthenticationKey,
      refreshOncePerReturn = false, initiallyFocused = true, refreshOnForeground = true, reauthenticationBaseline } = {}) {
      const effects = [], cleanups = [], completed = [], published = [];
      let snapshot = { status, screen: 'sign-in', loading: false, unavailable: false, busy: false,
        logoutUnconfirmed: false, reauthenticating: false, emailVerification: 'not-requested',
        totpURI: '', batch: null, resendAvailableAt: 0 };
      let result = { ok: true }, after = status, pending;
      let refreshStatus, refreshPending, refreshResult = { ok: true }, statusReads = 0;
      const store = {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        async refresh() {
          statusReads++;
          if (refreshPending) await refreshPending;
          if (refreshStatus) snapshot = { ...snapshot, status: refreshStatus };
          return refreshResult;
        },
        invalidate() {},
        startReauthentication() { snapshot = { ...snapshot, reauthenticating: true }; },
        navigate() {},
        progress: () => ({}),
      };
      async function finishOperation() {
        if (pending) await pending;
        snapshot = { ...snapshot, status: after, reauthenticating: result.ok ? false : snapshot.reauthenticating };
        return result;
      }
      for (const operation of ['signIn', 'verifyChallenge', 'signInWithPasskey']) store[operation] = finishOperation;
      const dependencies = {
        'react/jsx-runtime': require('react/jsx-runtime'),
        react: {
          useRef: value => ({ current: value }),
          useState: value => [typeof value === 'function' ? value() : value, () => {}],
          useCallback: callback => callback,
          useSyncExternalStore: () => snapshot,
          useEffect: callback => { effects.push(callback); },
        },
        'qrcode.react': { QRCodeSVG: () => null },
        './flow-context': { AuthenticationFlowContext: () => null },
        './authentication-client': { createAuthenticationClient: () => ({}) },
        './authentication-response': { readAuthenticationResponse: response => response.json() },
        './flow-store': { createAuthenticationFlowStore: () => store, authenticationServerSnapshot: snapshot },
      };
      const loaded = { exports: {} };
      const window = Object.assign(new globalThis.EventTarget(), { location: { href: 'https://synthetic.example.invalid/en/sign-in' } });
      const document = Object.assign(new globalThis.EventTarget(), { visibilityState: 'visible', hasFocus: () => initiallyFocused });
      new Function('module', 'exports', 'require', 'window', 'document', source)(loaded, loaded.exports, name => {
        assert(Object.hasOwn(dependencies, name), `Unexpected provider dependency: ${name}`);
        return dependencies[name];
      }, window, document);
      const element = loaded.exports.AuthenticationFlowProvider({ origin: 'https://synthetic.example.invalid', locale: 'en',
        children: null, initialScreen: 'sign-in', completeExistingSession, reauthenticationKey, refreshOncePerReturn, refreshOnForeground,
        reauthenticationBaseline,
        onComplete: value => completed.push(value), onSessionChange: value => published.push(value) });
      const controller = element.props.value;
      function mountEffects() {
        for (const effect of effects) {
          const cleanup = effect();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        }
      }
      function unmountEffects() { for (const cleanup of cleanups.splice(0)) cleanup(); }
      mountEffects();
      return { controller, completed, published,
        statusReads: () => statusReads,
        windowEvent(name) { window.dispatchEvent(new globalThis.Event(name)); },
        visibility(state, notify = true) {
          document.visibilityState = state;
          if (notify) document.dispatchEvent(new globalThis.Event('visibilitychange'));
        },
        replayEffects() { unmountEffects(); mountEffects(); },
        operation(next, response = { ok: true }, patch = {}) { after = next; result = response; snapshot = { ...snapshot, ...patch }; },
        defer() { let release; pending = new Promise(resolve => { release = resolve; }); return release; },
        refreshTo(next, response = { ok: true }) { refreshStatus = next; refreshResult = response; },
        deferRefresh() { let release; refreshPending = new Promise(resolve => { release = resolve; }); return release; },
        unmount: unmountEffects,
      };
    }

    test('inline replacement sign-in does not refresh a pending challenge on foreground return', async () => {
      const f = fixture({ reauthenticationKey: 'replace-authenticator', refreshOnForeground: false, refreshOncePerReturn: true });
      await Promise.resolve();
      assert.equal(f.statusReads(), 1);
      f.visibility('hidden');
      f.visibility('visible');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 1);
      f.operation(authenticated('new-session'));
      await f.controller.native.verifyChallenge('123456', 'totp');
      assert.equal(f.completed[0].session.id, 'new-session');
    });

    test('inline reauthentication can reuse the host entry receipt without another status fetch', async () => {
      const f = fixture({ reauthenticationKey: 'replace-authenticator', reauthenticationBaseline: authenticated('old-session'),
        refreshOnForeground: false, refreshOncePerReturn: true });
      f.replayEffects();
      await Promise.resolve();
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 0);
      assert.deepEqual(f.completed, []);
    });

    test('completed password, TOTP and passkey sign-in finish without a setup-complete click', async () => {
      for (const operation of ['signIn', 'verifyChallenge', 'signInWithPasskey']) {
        const f = fixture();
        f.operation(authenticated());
        assert.deepEqual(await f.controller.native[operation]('synthetic-value', 'totp'), { ok: true });
        assert.equal(f.completed.length, 1, operation);
        assert.equal(f.completed[0].session.id, 'current-session');
        assert.equal(f.published[0], null, 'Prior content is concealed before the native operation.');
        f.controller.native.finish();
        await Promise.resolve();
        assert.equal(f.completed.length, 1, 'A later completion click cannot duplicate navigation.');
        f.unmount();
      }
    });

    test('a password challenge, unfinished setup or failed sign-in cannot finish', async () => {
      for (const [status, response] of [[{ state: 'signed-out' }, { ok: true }],
        [authenticated('setup-session', false), { ok: true }],
        [authenticated('old-session'), { ok: false, message: 'native.invalidCredentials' }]]) {
        const f = fixture();
        f.operation(status, response);
        await f.controller.native.signIn('synthetic@example.invalid', 'synthetic-password');
        assert.deepEqual(f.completed, []);
        f.unmount();
      }
    });

    test('unavailable, busy and unconfirmed-logout state cannot announce completion', async () => {
      for (const name of ['unavailable', 'busy', 'logoutUnconfirmed']) {
        const f = fixture();
        f.operation(authenticated(), { ok: true }, { [name]: true });
        await f.controller.native.signInWithPasskey();
        assert.deepEqual(f.completed, [], name);
        f.unmount();
      }
    });

    test('an existing complete session may resume only when the routed host opts in', async () => {
      for (const optedIn of [false, true]) {
        const f = fixture({ status: authenticated(), completeExistingSession: optedIn });
        await Promise.resolve();
        assert.equal(f.completed.length, optedIn ? 1 : 0);
        f.unmount();
      }
    });

    test('routed Auth reads once when focus and visibility report the same foreground return', async () => {
      for (const focusFirst of [true, false]) {
        const f = fixture({ refreshOncePerReturn: true });
        await Promise.resolve();
        const release = f.deferRefresh();
        assert.equal(f.statusReads(), 1, 'Entry status is a single read.');
        f.windowEvent('focus');
        assert.equal(f.statusReads(), 1, 'An entry focus event must not supersede the entry read.');
        f.windowEvent('blur');
        f.visibility('hidden');
        f.windowEvent('focus');
        assert.equal(f.statusReads(), 1, 'A focus event while hidden must wait for visibility.');
        if (focusFirst) {
          f.visibility('visible', false);
          f.windowEvent('focus');
        }
        f.visibility('visible');
        if (!focusFirst) f.windowEvent('focus');
        assert.equal(f.statusReads(), 2, 'The two return signals must produce one new read.');
        f.windowEvent('blur');
        f.windowEvent('focus');
        assert.equal(f.statusReads(), 3, 'A later window-only return must read even while the first is in flight.');
        release();
        await Promise.resolve();
        f.unmount();
        f.windowEvent('blur');
        f.windowEvent('focus');
        f.visibility('hidden');
        f.visibility('visible');
        assert.equal(f.statusReads(), 3, 'An unmounted Auth provider must not refresh.');
      }
    });

    test('routed Auth skips a replayed entry read and checks on first focus if mounted unfocused', async () => {
      const f = fixture({ refreshOncePerReturn: true, initiallyFocused: false });
      f.replayEffects();
      await Promise.resolve();
      assert.equal(f.statusReads(), 1, 'Only the active effect sends the entry request.');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 2, 'An initially unfocused page still checks on a genuine first focus.');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 2);
      f.unmount();
    });

    test('embedded Auth keeps its existing focus and visibility refresh behavior', () => {
      const f = fixture();
      f.visibility('hidden');
      f.visibility('visible');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 3);
      f.unmount();
    });

    test('a session-end entry cannot reuse the old cookie before fresh sign-in', async () => {
      const f = fixture({ status: authenticated('ended-session'), completeExistingSession: true,
        reauthenticationKey: 'session-ended' });
      await Promise.resolve();
      assert.deepEqual(f.completed, []);
      f.operation(authenticated('new-session'));
      await f.controller.native.verifyChallenge('synthetic-code', 'totp');
      assert.equal(f.completed.length, 1);
      assert.equal(f.completed[0].session.id, 'new-session');
      f.unmount();
    });

    test('late sign-in after the host unmounts cannot navigate', async () => {
      const f = fixture();
      f.operation(authenticated());
      const release = f.defer();
      const pending = f.controller.native.signInWithPasskey();
      f.unmount(); release(); await pending;
      assert.deepEqual(f.completed, []);
    });

    test('finishing optional passkey setup waits for authoritative status and needs no summary click', async () => {
      const f = fixture({ status: authenticated('onboarding-session') });
      f.refreshTo(authenticated('onboarding-session'));
      const release = f.deferRefresh();
      const finishing = f.controller.native.finish();
      await Promise.resolve();
      assert.deepEqual(f.completed, [], 'The previous setup snapshot cannot finish a pending refresh.');
      release();
      assert.deepEqual(await finishing, { ok: true });
      assert.equal(f.completed.length, 1);
      await f.controller.native.finish();
      assert.equal(f.completed.length, 1, 'Repeated Continue cannot duplicate completion.');
      f.unmount();
    });

    test('completion cannot bypass missing setup, a revoked session or a failed refresh', async () => {
      for (const [status, response] of [[authenticated('pending-setup', false), { ok: true }],
        [{ state: 'signed-out' }, { ok: true }], [authenticated(), { ok: false, message: 'native.unavailable' }]]) {
        const f = fixture();
        f.refreshTo(status, response);
        assert.deepEqual(await f.controller.native.finish(), response);
        assert.deepEqual(f.completed, []);
        f.unmount();
      }
    });

    test('a failed completion can be explicitly retried and late completion cannot navigate', async () => {
      const f = fixture();
      f.refreshTo(authenticated(), { ok: false, message: 'native.unavailable' });
      await f.controller.native.finish();
      assert.deepEqual(f.completed, []);
      f.refreshTo(authenticated());
      await f.controller.native.finish();
      assert.equal(f.completed.length, 1);
      f.unmount();

      const late = fixture();
      late.refreshTo(authenticated());
      const release = late.deferRefresh();
      const finishing = late.controller.native.finish();
      late.unmount(); release(); await finishing;
      assert.deepEqual(late.completed, []);
    });
  });
});

describe('Authentication flow state', async () => {
  const { structuredClone } = globalThis;

  const ts = require('typescript');
  const modules = new Map();
  for (const name of ['flow-store', 'authentication-client', 'setup-state', 'passkey-enrollment-contract']) {
    const source = await readFile(path.join(app, `src/features/authentication/${name}.ts`), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    modules.set(`./${name}`, { source: compiled });
  }
  function load(name) {
    if (name === 'zustand/vanilla') return require(name);
    if (name === '@better-auth/passkey/client') return { passkeyClient: () => ({}) };
    if (name === 'better-auth/client/plugins') return { twoFactorClient: () => ({}) };
    if (name === 'better-auth/react') return { createAuthClient() { throw new Error('No native transport in store unit tests.'); } };
    const loadedModule = modules.get(name);
    assert(loadedModule, `Unexpected test dependency: ${name}`);
    if (!loadedModule.exports) {
      loadedModule.exports = {};
      new Function('require', 'exports', 'module', loadedModule.source)(load, loadedModule.exports, loadedModule);
    }
    return loadedModule.exports;
  }
  const { createAuthenticationFlowStore, parseOnboardingStatus, authenticationServerSnapshot } = load('./flow-store');
  const firstVersion = '11111111-1111-4111-8111-111111111111';
  const nextVersion = '22222222-2222-4222-8222-222222222222';
  const uri = 'otpauth://totp/Jambo:fixture?secret=JBSWY3DPEHPK3PXP&issuer=Jambo';
  const codes = ['fixture-code-one', 'fixture-code-two'];
  function account(overrides = {}) {
    return { state: 'authenticated', account: { id: 'account-one', email: 'fixture@example.invalid', emailVerified: true },
      session: { id: 'session-one', factorMethod: null }, authenticator: 'absent',
      recoveryCodesVersion: null, recoveryCodesAcknowledgedVersion: null, hasPasskey: false, setupComplete: false, ...overrides };
  }
  function fixture(initial = account(), initialScreen, initialStatus) {
    const state = { status: initial, calls: [], statusReads: 0, lostAck: false, logoutFails: false, lostGeneration: false, readFailure: false };
    const call = name => { state.calls.push(name); };
    const client = {
      async signUp() { call('signUp'); return { data: { token: 'NEVER-RETAIN-TOKEN', emailVerification: 'requested' } }; },
      async resendVerification() { call('resend'); return { data: { success: true } }; },
      async verifyEmail() { call('verifyEmail'); return { data: { status: true, token: null } }; },
      async signIn() { call('signIn'); state.status = account(); return { data: { token: 'NEVER-RETAIN-TOKEN' } }; },
      async verifyTotp() {
        call('verifyTotp'); state.status = { ...state.status, authenticator: 'verified', session: { id: 'rotated-session', factorMethod: 'totp' } };
        return { data: { token: 'NEVER-RETAIN-TOKEN' } };
      },
      async verifyRecoveryCode() { call('verifyRecovery'); state.status = { ...state.status, session: { id: 'recovery-session', factorMethod: 'recovery-code' } }; return { data: {} }; },
      async enableAuthenticator() {
        call('enable'); state.status = { ...state.status, authenticator: 'pending', recoveryCodesVersion: firstVersion };
        if (state.lostGeneration) return { error: { code: 'REQUEST_UNCONFIRMED' } };
        return { data: { totpURI: uri, backupCodes: codes, recoveryCodesVersion: firstVersion } };
      },
      async restoreAuthenticator() { call('restore'); return { data: { totpURI: uri } }; },
      async regenerateRecoveryCodes() {
        call('regenerate'); state.status = { ...state.status, recoveryCodesVersion: nextVersion, recoveryCodesAcknowledgedVersion: null, setupComplete: false };
        if (state.lostGeneration) return { error: { code: 'REQUEST_UNCONFIRMED' } };
        return { data: { backupCodes: ['replacement-code'], recoveryCodesVersion: nextVersion } };
      },
      async addPasskey() { call('addPasskey'); state.status = { ...state.status, hasPasskey: true }; return { data: { id: 'fixture-passkey', userId: state.status.account.id } }; },
      async signInWithPasskey() { call('signInWithPasskey'); state.status = account({ session: { id: 'passkey-session', factorMethod: 'passkey' } }); return { data: {} }; },
      async signOut() { call('signOut'); if (state.logoutFails) return { error: { code: 'LOGOUT_NOT_CONFIRMED', status: 503 } }; state.status = { state: 'signed-out' }; return { data: { success: true } }; },
    };
    const store = createAuthenticationFlowStore({ client,
      async readStatus() {
        state.statusReads++;
        if (state.readFailure) throw new Error('Synthetic transport outage.');
        if (state.nextRead) { const pending = state.nextRead; state.nextRead = null; return pending; }
        return structuredClone(state.status);
      },
      async acknowledge(version) {
        call('acknowledge'); assert.equal(version, state.status.recoveryCodesVersion);
        state.status = { ...state.status, recoveryCodesAcknowledgedVersion: version, setupComplete: state.status.authenticator === 'verified' };
        return state.lostAck ? { error: { code: 'REQUEST_UNCONFIRMED' } } : { data: { ok: true } };
      }, callbackURL: 'http://localhost:3009/?onboarding=sign-in', initialScreen, initialStatus });
    return { state, client, store };
  }
  async function enrolled() {
    const value = fixture(); await value.store.refresh();
    assert.deepEqual(await value.store.initializeAuthenticator('synthetic-password'), { ok: true });
    assert.deepEqual(await value.store.verifyAuthenticator('123456'), { ok: true });
    return value;
  }

  test('native status parsing discards credentials and rejects contradictory completion', () => {
    const value = account(); value.token = 'SECRET'; value.session.token = 'SECRET';
    assert(!JSON.stringify(parseOnboardingStatus(value)).includes('SECRET'));
    assert.throws(() => parseOnboardingStatus({ ...value, setupComplete: true }));
    assert(!JSON.stringify(authenticationServerSnapshot).includes('fixture-code'));
  });

  test('registration has no authenticated completion or retained password/token', async () => {
    const { store } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Local fixture', email: 'fixture@example.invalid', password: 'NEVER-RETAIN-PASSWORD', confirmPassword: 'NEVER-RETAIN-PASSWORD' });
    assert.equal(store.getSnapshot().screen, 'email-verification');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert(!JSON.stringify(store.getSnapshot()).includes('NEVER-RETAIN'));
    assert.equal(store.getSnapshot().emailVerification, 'requested');
  });

  test('signup receipt distinguishes requested code from post-account issuance failure and missing acknowledgement', async () => {
    for (const [data, expected] of [
      [{ token: null, emailVerification: 'requested' }, 'requested'],
      [{ token: null, emailVerification: 'delivery-unavailable' }, 'delivery-unavailable'],
      [{ token: null, emailVerification: 'unconfirmed' }, 'unconfirmed'],
      [{ token: null }, 'unconfirmed'],
      [undefined, 'unconfirmed'],
    ]) {
      const { store, client } = fixture({ state: 'signed-out' });
      client.signUp = async () => ({ data });
      assert.deepEqual(await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' }), { ok: true });
      assert.equal(store.getSnapshot().screen, 'email-verification');
      assert.equal(store.getSnapshot().emailVerification, expected);
      assert.equal(store.getSnapshot().emailHint, 'fixture@example.invalid');
      assert.equal(store.getSnapshot().status.state, 'signed-out');
      assert.equal(store.getSnapshot().resendAvailableAt, 0, 'Signup never manufactures a successful resend cooldown.');
      assert.deepEqual(await store.resendEmail(), { ok: true }, 'explicit resend can recover after account creation without another signup');
    }
  });

  test('unknown signup server failure does not infer account creation or manufacture a code request receipt', async () => {
    const { store, client } = fixture({ state: 'signed-out' });
    client.signUp = async () => ({ error: { code: 'UNKNOWN_ERROR', status: 500 } });
    assert.deepEqual(await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' }), { ok: false, message: 'native.requestUnconfirmed' });
    assert.equal(store.getSnapshot().screen, 'registration');
    assert.equal(store.getSnapshot().emailVerification, 'not-requested');
    assert.equal(store.getSnapshot().emailHint, '');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
  });

  test('email OTP verifies ownership and resumes normal sign-in without a session, factor proof or retained code', async () => {
    const { store, client, state } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    const requests = [];
    client.verifyEmail = async (input, language) => {
      requests.push({ input, language });
      return { data: { status: true, token: null, user: { id: 'DO-NOT-RETAIN-NATIVE-USER' } } };
    };
    assert.deepEqual(await store.verifyEmailCode('456789', 'sw'), { ok: true });
    assert.deepEqual(requests, [{ input: { email: 'fixture@example.invalid', otp: '456789' }, language: 'sw' }]);
    assert.equal(store.getSnapshot().screen, 'sign-in');
    assert.equal(store.getSnapshot().emailVerification, 'verified');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.equal(store.progress().emailVerified, false, 'email ownership is not an authenticated account DTO');
    assert.equal(store.getSnapshot().challengePending, false);
    assert.equal(store.getSnapshot().batch, null);
    assert.equal(state.calls.includes('signIn'), false);
    for (const secret of ['456789', 'DO-NOT-RETAIN-NATIVE-USER']) assert(!JSON.stringify(store.getSnapshot()).includes(secret));
  });

  test('email OTP rejects malformed input, expired/rejected codes and unconfirmed native acknowledgements', async () => {
    const { store, client } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    let calls = 0;
    client.verifyEmail = async () => { calls++; return { data: { status: true, token: null } }; };
    for (const code of ['', '12345', '1234567', '12 3456', '١٢٣٤٥٦']) assert.deepEqual(await store.verifyEmailCode(code), { ok: false, message: 'native.emailCodeInvalid' });
    assert.equal(calls, 0);
    for (const [code, message] of [['INVALID_OTP', 'native.emailCodeInvalid'], ['OTP_EXPIRED', 'native.emailCodeExpired'], ['TOO_MANY_ATTEMPTS', 'native.emailCodeRequired']]) {
      client.verifyEmail = async () => ({ error: { code, status: 400 } });
      assert.deepEqual(await store.verifyEmailCode('123456'), { ok: false, message });
      assert.equal(store.getSnapshot().screen, 'email-verification');
      assert.equal(store.getSnapshot().status.state, 'signed-out');
    }
    for (const data of [null, {}, { status: true }, { status: true, token: 'unexpected-token' }, { status: false, token: null }]) {
      client.verifyEmail = async () => ({ data });
      assert.deepEqual(await store.verifyEmailCode('123456'), { ok: false, message: 'native.requestUnconfirmed' });
    }
  });

  test('email code requests require native acknowledgement and retain cooldown without claiming inbox delivery', async () => {
    const { store, client } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    client.resendVerification = async () => ({ data: { status: true } });
    assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.emailCodeUnconfirmed' });
    assert.equal(store.getSnapshot().emailVerification, 'unconfirmed');
    client.resendVerification = async () => ({ error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 45 });
    assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.rateLimited' });
    assert(store.getSnapshot().resendAvailableAt >= Date.now() + 44_000);
    client.resendVerification = async () => ({ data: { success: true } });
    assert.deepEqual(await store.resendEmail(), { ok: true });
    assert.equal(store.getSnapshot().emailVerification, 'sent', 'native acknowledgement describes the request, not mailbox delivery');
    client.resendVerification = async () => ({ error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 45 });
    assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.rateLimited' });
    assert.equal(store.getSnapshot().emailVerification, 'sent', 'a rejected resend does not invalidate the prior code request');
    client.resendVerification = async () => ({ error: { code: 'UNKNOWN_ERROR', status: 503 } });
    assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.emailCodeUnconfirmed' });
    assert.equal(store.getSnapshot().emailVerification, 'unconfirmed');
  });

  test('an awaited resend delivery failure replaces earlier success and permits an explicit retry', async () => {
    for (const priorState of ['requested', 'sent']) {
      const { store, client } = fixture({ state: 'signed-out' });
      await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
      if (priorState === 'sent') assert.deepEqual(await store.resendEmail(), { ok: true });
      const priorCooldown = store.getSnapshot().resendAvailableAt;
      let respond;
      client.resendVerification = () => new Promise(resolve => { respond = resolve; });
      const pending = store.resendEmail();
      assert.equal(store.getSnapshot().busy, true);
      assert.equal(store.getSnapshot().emailVerification, priorState);
      respond({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 503 } });
      assert.deepEqual(await pending, { ok: false, message: 'native.emailCodeDeliveryUnavailable' });
      assert.equal(store.getSnapshot().busy, false);
      assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
      assert.equal(store.getSnapshot().resendAvailableAt, priorCooldown, 'A failed send must not create or extend the success cooldown.');
      assert.equal(store.getSnapshot().screen, 'email-verification');
      assert.equal(store.getSnapshot().status.state, 'signed-out');
      assert.equal(store.getSnapshot().totpURI, '');
      assert.equal(store.getSnapshot().batch, null);
      client.resendVerification = async () => ({ data: { success: true } });
      const retryStartedAt = Date.now();
      assert.deepEqual(await store.resendEmail(), { ok: true });
      assert.equal(store.getSnapshot().emailVerification, 'sent');
      assert.ok(store.getSnapshot().resendAvailableAt >= retryStartedAt + 30_000);
      client.resendVerification = async () => ({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 429 }, retryAfterSeconds: 45 });
      assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.rateLimited' });
      assert.equal(store.getSnapshot().emailVerification, 'sent', 'HTTP throttling takes priority over the native error label.');
      assert.ok(store.getSnapshot().resendAvailableAt >= Date.now() + 44_000);
    }
  });

  test('invalidated email verification cannot move a discarded signup flow or falsely complete sign-in', async () => {
    const { store, client } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    let release;
    client.verifyEmail = () => new Promise(resolve=>{ release = resolve; });
    const pending = store.verifyEmailCode('123456');
    store.invalidate();
    release({ data: { status: true, token: null } });
    assert.equal((await pending).ok, false);
    assert.equal(store.getSnapshot().emailVerification, 'not-requested');
    assert.equal(store.getSnapshot().emailHint, '');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
  });

  test('unavailable authoritative status after email verification cannot claim completion', async () => {
    const { store, state } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    state.readFailure = true;
    assert.deepEqual(await store.verifyEmailCode('123456'), { ok: false, message: 'native.requestUnconfirmed' });
    assert.equal(store.getSnapshot().unavailable, true);
    assert.notEqual(store.getSnapshot().emailVerification, 'verified');
  });

  test('registration and resend pass the current action language without storing it in account state', async () => {
    const { store, client } = fixture({ state: 'signed-out' });
    const requests = [];
    client.signUp = async (input, pageLanguage) => { requests.push({ operation: 'signup', input, pageLanguage }); return { data: {} }; };
    client.resendVerification = async (input, pageLanguage) => { requests.push({ operation: 'resend', input, pageLanguage }); return { data: { success: true } }; };
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' }, 'sw');
    await store.resendEmail('en');
    assert.deepEqual(requests.map(({ operation, pageLanguage }) => ({ operation, pageLanguage })), [
      { operation: 'signup', pageLanguage: 'sw' }, { operation: 'resend', pageLanguage: 'en' },
    ]);
    assert.deepEqual(requests[1].input, { email: requests[0].input.email });
    assert.equal(Object.hasOwn(store.getSnapshot(), 'pageLanguage'), false);
  });

  test('credential success requiring a challenge never pretends to be a signed-in session', async () => {
    const { store, client } = fixture({ state: 'signed-out' });
    client.signIn = async () => ({ data: { twoFactorRedirect: true } });
    await store.signIn('fixture@example.invalid', 'synthetic-password');
    assert.equal(store.getSnapshot().screen, 'challenge');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
  });

  test('unverified email sign-in restores an explicit resend path without sending mail or claiming a session', async () => {
    const { store, client, state } = fixture({ state: 'signed-out' }, 'sign-in');
    await store.refresh();
    client.signIn = async () => { state.calls.push('signIn'); return { error: { code: 'EMAIL_NOT_VERIFIED', status: 403 } }; };
    assert.deepEqual(await store.signIn('  fixture@example.invalid  ', 'synthetic-password'), { ok: false, message: 'native.emailUnverified' });
    assert.equal(store.getSnapshot().screen, 'email-verification');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.equal(store.progress().email, 'fixture@example.invalid');
    assert.equal(store.getSnapshot().totpURI, '');
    assert.equal(store.getSnapshot().batch, null);
    assert.deepEqual(state.calls, ['signIn']);
    assert.deepEqual(await store.resendEmail(), { ok: true });
    assert.deepEqual(state.calls, ['signIn', 'resend']);
  });

  test('unverified email rejection cannot move explicit reauthentication to another account setup', async () => {
    const { store, client } = fixture();
    await store.refresh();
    const previousSession = store.getSnapshot().status.session.id;
    store.startReauthentication();
    client.signIn = async () => ({ error: { code: 'EMAIL_NOT_VERIFIED', status: 403 } });
    assert.equal((await store.signIn('another@example.invalid', 'synthetic-password')).ok, false);
    assert.equal(store.getSnapshot().screen, 'sign-in');
    assert.equal(store.getSnapshot().reauthenticating, true);
    assert.equal(store.getSnapshot().status.session.id, previousSession);
  });

  test('first codes remain bound to their original UUID through real-style session rotation', async () => {
    const { store } = await enrolled();
    assert.equal(store.getSnapshot().status.session.id, 'rotated-session');
    assert.equal(store.getSnapshot().batch.version, firstVersion);
    assert.deepEqual(store.getSnapshot().batch.codes, codes);
    assert.equal(store.getSnapshot().totpURI, '');
  });

  test('resume of a pending factor restores its existing QR without another enable', async () => {
    const { store, state } = fixture(account({ authenticator: 'pending', recoveryCodesVersion: firstVersion }));
    await store.refresh(); assert(!state.calls.includes('enable'));
    await store.initializeAuthenticator('synthetic-password');
    assert.deepEqual(state.calls, ['restore']); assert.equal(store.getSnapshot().totpURI, uri);
    assert.equal(store.getSnapshot().batch, null);
  });

  test('an uncertain enable is reconciled; explicit retry restores rather than replaces enrollment', async () => {
    const { store, state } = fixture(); await store.refresh(); state.lostGeneration = true;
    assert.equal((await store.initializeAuthenticator('synthetic-password')).ok, false);
    assert.equal(store.getSnapshot().status.authenticator, 'pending');
    state.lostGeneration = false; await store.initializeAuthenticator('synthetic-password');
    assert.deepEqual(state.calls, ['enable', 'restore']); assert.equal(store.getSnapshot().batch, null);
  });

  test('reload with lost plaintext requires explicit password-confirmed replacement', async () => {
    const { store, state } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion, session: { id: 'verified', factorMethod: 'totp' } }));
    await store.refresh(); assert.equal(store.getSnapshot().batch, null);
    assert.equal((await store.regenerateRecoveryCodes()).ok, false); assert.deepEqual(state.calls, []);
    await store.regenerateRecoveryCodes('synthetic-password');
    assert.equal(store.getSnapshot().batch.version, nextVersion);
    assert.equal(store.getSnapshot().status.recoveryCodesAcknowledgedVersion, null);
  });

  test('current-password actions distinguish missing input, rejection and uncertain completion', async () => {
    const operations = [
      { name: 'enable', initial: account(), method: 'enableAuthenticator', action: 'initializeAuthenticator' },
      { name: 'restore', initial: account({ authenticator: 'pending', recoveryCodesVersion: firstVersion }), method: 'restoreAuthenticator', action: 'initializeAuthenticator' },
      { name: 'regenerate', initial: account({ authenticator: 'verified', recoveryCodesVersion: firstVersion }), method: 'regenerateRecoveryCodes', action: 'regenerateRecoveryCodes' },
    ];
    for (const operation of operations) {
      const { store, client, state } = fixture(operation.initial);
      await store.refresh();
      assert.deepEqual(await store[operation.action](''), { ok: false, message: 'native.passwordRequired' }, operation.name);
      assert.deepEqual(state.calls, [], `${operation.name}: missing input must not make a native call`);
      client[operation.method] = async () => {
        state.calls.push(operation.name);
        return { error: { code: 'INVALID_PASSWORD', status: 401 } };
      };
      assert.deepEqual(await store[operation.action]('rejected-synthetic-password'), { ok: false, message: 'native.passwordInvalid' }, operation.name);
      assert.deepEqual(state.calls, [operation.name]);
      assert.equal(store.getSnapshot().batch, null);
      assert.equal(store.getSnapshot().totpURI, '');

      for (const code of ['REQUEST_UNCONFIRMED', 'NEW_UNKNOWN_NATIVE_CODE']) {
        client[operation.method] = async () => ({ error: { code, status: 503 } });
        assert.deepEqual(await store[operation.action]('synthetic-password'), { ok: false, message: 'native.requestUnconfirmed' }, `${operation.name}:${code}`);
        assert.equal(store.getSnapshot().batch, null);
        assert.equal(store.getSnapshot().totpURI, '');
      }
    }
  });

  test('another tab replacing a batch clears old visible codes and rejects their acknowledgement', async () => {
    const { store, state } = await enrolled();
    state.status = { ...state.status, recoveryCodesVersion: nextVersion }; await store.refresh();
    assert.equal(store.getSnapshot().batch, null);
    assert.equal((await store.acknowledgeRecoveryCodes(firstVersion)).ok, false);
    assert(!state.calls.includes('acknowledge'));
  });

  test('lost acknowledgement receipt is confirmed by rereading the exact saved batch', async () => {
    const { store, state } = await enrolled(); state.lostAck = true;
    assert.deepEqual(await store.acknowledgeRecoveryCodes(firstVersion), { ok: true });
    assert.equal(store.getSnapshot().status.setupComplete, true);
    assert.equal(store.getSnapshot().batch, null);
  });

  test('lost regeneration receipt does not relabel old codes with the latest server UUID', async () => {
    const { store, state } = await enrolled(); state.lostGeneration = true;
    assert.equal((await store.regenerateRecoveryCodes('synthetic-password')).message, 'native.requestUnconfirmed');
    assert.equal(store.getSnapshot().status.recoveryCodesVersion, nextVersion);
    assert.equal(store.getSnapshot().batch, null);
  });

  test('revocation and status outages conceal transient secrets without fabricating logout success', async () => {
    const { store, state } = await enrolled(); state.readFailure = true;
    await store.refresh(); assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().unavailable, true);
    state.readFailure = false; state.status = { state: 'signed-out' }; await store.refresh();
    assert.equal(store.getSnapshot().status.state, 'signed-out'); assert.equal(store.getSnapshot().screen, 'sign-in');
  });

  test('unconfirmed logout blocks other navigation and retries native revocation', async () => {
    const { store, state } = await enrolled(); state.logoutFails = true;
    assert.equal((await store.logout()).message, 'native.logoutUnconfirmed');
    assert.equal(store.getSnapshot().logoutUnconfirmed, true); assert.equal(store.getSnapshot().batch, null);
    const before = store.getSnapshot().screen; store.navigate('registration'); assert.equal(store.getSnapshot().screen, before);
    state.logoutFails = false; assert.deepEqual(await store.logout(), { ok: true });
    assert.equal(store.getSnapshot().logoutUnconfirmed, false); assert.equal(store.getSnapshot().status.state, 'signed-out');
  });

  test('verified passkey sign-in proceeds directly without issuing a TOTP call', async () => {
    const { store, state } = fixture({ state: 'signed-out' });
    await store.signInWithPasskey();
    assert.equal(store.getSnapshot().status.session.factorMethod, 'passkey');
    assert.deepEqual(state.calls, ['signInWithPasskey']);
  });

  test('a recovery sign-in remains explicitly distinguishable from TOTP assurance', async () => {
    const { store } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion, recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
    await store.verifyChallenge('synthetic-recovery-code', 'recovery-code');
    assert.equal(store.getSnapshot().status.session.factorMethod, 'recovery-code');
    assert.equal(store.getSnapshot().status.setupComplete, true);
  });

  test('overlapping duplicate operations issue only one native write', async () => {
    const { store, client } = fixture({ state: 'signed-out' }); let release;
    client.signUp = () => new Promise(resolve => { release = resolve; });
    const input = { name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' };
    const first = store.register(input); assert.equal((await store.register(input)).ok, false);
    release({ data: {} }); assert.equal((await first).ok, true);
  });

  test('another tab replacing pending enrollment clears both the old QR and its codes', async () => {
    const { store, state } = fixture(); await store.refresh();
    await store.initializeAuthenticator('synthetic-password'); assert.equal(store.getSnapshot().totpURI, uri);
    state.status = { ...state.status, recoveryCodesVersion: nextVersion }; await store.refresh();
    assert.equal(store.getSnapshot().totpURI, ''); assert.equal(store.getSnapshot().batch, null);
  });

  test('unexpected same-account session replacement cannot inherit transient recovery codes', async () => {
    const { store, state } = await enrolled();
    state.status = { ...state.status, session: { id: 'another-sign-in', factorMethod: 'totp' } }; await store.refresh();
    assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
  });

  test('a failed logout rejects direct mutation and refresh calls until revocation retry succeeds', async () => {
    const { store, state } = await enrolled(); state.logoutFails = true; await store.logout();
    const count = state.calls.length;
    assert.equal((await store.regenerateRecoveryCodes('synthetic-password')).message, 'native.logoutUnconfirmed');
    assert.equal((await store.refresh()).message, 'native.logoutUnconfirmed');
    assert.equal(state.calls.length, count); assert.equal(store.getSnapshot().batch, null);
  });

  test('lost successful TOTP receipt resumes only after current rotated TOTP state is confirmed', async () => {
    const { store, client } = fixture(); await store.refresh(); await store.initializeAuthenticator('synthetic-password');
    const original = client.verifyTotp;
    client.verifyTotp = async () => { await original(); return { error: { code: 'REQUEST_UNCONFIRMED' } }; };
    assert.equal((await store.verifyAuthenticator('123456')).ok, true);
    assert.equal(store.getSnapshot().screen, 'recovery-codes');
    assert.equal(store.getSnapshot().batch.version, firstVersion); assert.equal(store.getSnapshot().totpURI, '');
  });

  test('another tab adding a passkey does not turn this cancelled ceremony into success', async () => {
    const { store, client, state } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
    await store.refresh();
    client.addPasskey = async () => { state.status = { ...state.status, hasPasskey: true }; return { error: { code: 'AUTH_CANCELLED' } }; };
    assert.equal((await store.addPasskey('Fixture')).message, 'native.passkeyCancelled');
    assert.equal(store.getSnapshot().status.hasPasskey, true);
  });

  test('a status read started before a newer sign-in cannot restore the previous account', async () => {
    const { store, client, state } = fixture(); let release;
    state.nextRead = new Promise(resolve => { release = resolve; });
    const stale = store.refresh();
    client.signIn = async () => { state.status = account({ account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true } }); return { data: {} }; };
    await store.signIn('other@example.invalid', 'synthetic-password'); release(account()); await stale;
    assert.equal(store.getSnapshot().status.account.id, 'account-two'); assert.equal(store.getSnapshot().unavailable, false);
  });

  test('out-of-order refresh responses retain the newest server snapshot', async () => {
    const { store, state } = fixture(); let release;
    state.nextRead = new Promise(resolve => { release = resolve; }); const first = store.refresh();
    state.status = account({ account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true } });
    await store.refresh(); release(account()); await first;
    assert.equal(store.getSnapshot().status.account.id, 'account-two');
  });

  test('account switches discard secret material even when a fixture repeats a version UUID', async () => {
    const { store, state } = await enrolled();
    state.status = { ...state.status, account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true } };
    await store.refresh(); assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
  });

  test('discarding a mounted flow clears secrets and invalidates an outstanding old read', async () => {
    const { store, state } = await enrolled(); let release;
    state.nextRead = new Promise(resolve => { release = resolve; });
    const oldRead = store.refresh(); store.invalidate(); release(state.status); await oldRead;
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
  });

  test('passkey success requires the native saved credential response for this account', async () => {
    const { store, state, client } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
    await store.refresh();
    client.addPasskey = async () => { state.status = { ...state.status, hasPasskey: true }; return { data: {} }; };
    assert.equal((await store.addPasskey('Fixture')).message, 'native.requestUnconfirmed');
  });

  test('a discarded registration response cannot restore an old account hint', async () => {
    const { store, client } = fixture({ state: 'signed-out' }); let release;
    client.signUp = () => new Promise(resolve => { release = resolve; });
    const pending = store.register({ name: 'Fixture', email: 'old@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    store.invalidate(); const current = store.getSnapshot();
    release({ data: {} }); assert.equal((await pending).ok, false);
    assert.equal(store.getSnapshot(), current); assert.equal(current.emailHint, '');
  });

  test('a discarded challenge response cannot restore a pending challenge or retry deadline', async () => {
    const { store, client } = fixture({ state: 'signed-out' }); let release;
    client.signIn = () => new Promise(resolve => { release = resolve; });
    const pending = store.signIn('old@example.invalid', 'synthetic');
    store.invalidate(); const current = store.getSnapshot();
    release({ error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 120 });
    assert.equal((await pending).ok, false); assert.equal(store.getSnapshot(), current);
    assert.equal(current.challengePending, false);
  });

  test('a discarded resend response cannot change a fresh flow countdown', async () => {
    const { store, client } = fixture({ state: 'signed-out' }); let release;
    await store.register({ name: 'Fixture', email: 'old@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    client.resendVerification = () => new Promise(resolve => { release = resolve; });
    const pending = store.resendEmail(); store.invalidate(); const current = store.getSnapshot();
    release({ data: {} }); assert.equal((await pending).ok, false);
    assert.equal(store.getSnapshot(), current);
  });

  test('a late discarded logout cannot overwrite refreshed identity or leave it busy', async () => {
    const { store, client } = fixture(); await store.refresh(); let release;
    client.signOut = () => new Promise(resolve => { release = resolve; });
    const pending = store.logout(); store.invalidate(); await store.refresh();
    const current = store.getSnapshot();
    release({ data: { success: true } }); assert.equal((await pending).ok, false);
    assert.equal(store.getSnapshot(), current);
    assert.equal(current.status.state, 'authenticated'); assert.equal(current.busy, false);
  });

  test('a discarded rejected write cannot erase a newer flow authenticator material', async () => {
    const { store, client } = fixture(); let rejectRegistration;
    client.signUp = () => new Promise((resolve, reject) => { rejectRegistration = reject; });
    const pending = store.register({ name: 'Fixture', email: 'old@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    store.invalidate(); await store.refresh(); await store.initializeAuthenticator('synthetic');
    const current = store.getSnapshot(); assert.equal(current.totpURI, uri); assert(current.batch);
    rejectRegistration(new Error('Delayed synthetic transport failure.'));
    assert.equal((await pending).ok, false); assert.equal(store.getSnapshot(), current);
  });

  test('explicit reauthentication clears secrets and status refresh cannot skip its sign-in panel', async () => {
    const { store } = await enrolled();
    const identity = store.getSnapshot().status;
    store.startReauthentication();
    assert.equal(store.getSnapshot().status, identity);
    assert.equal(store.getSnapshot().reauthenticating, true);
    assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
    await store.refresh(); assert.equal(store.getSnapshot().screen, 'sign-in');
    assert.equal(store.getSnapshot().reauthenticating, true);
  });

  test('reauthentication remains concealed through a challenge until verified native sign-in', async () => {
    const { store, client, state } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
    await store.refresh(); store.startReauthentication();
    client.signIn = async () => ({ data: { twoFactorRedirect: true } });
    await store.signIn('fixture@example.invalid', 'synthetic');
    assert.equal(store.getSnapshot().reauthenticating, true); assert.equal(store.getSnapshot().screen, 'challenge');
    state.status = account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true });
    assert.equal((await store.verifyChallenge('123456', 'totp')).ok, true);
    assert.equal(store.getSnapshot().reauthenticating, false);
  });

  test('foreground old-cookie reads preserve reauthentication challenge until one native factor completion', async () => {
    const old = account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true,
      session: { id: 'old-session', factorMethod: 'totp' } });
    const { store, client, state } = fixture(old);
    await store.refresh(); store.startReauthentication();
    let passwords = 0, factors = 0;
    client.signIn = async () => { passwords++; return { data: { twoFactorRedirect: true } }; };
    client.verifyTotp = async () => {
      factors++;
      state.status = { ...old, session: { id: 'fresh-session', factorMethod: 'totp' } };
      return { data: {} };
    };
    assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic'), { ok: true });
    for (const status of [old, old, { state: 'signed-out' }, old]) {
      state.status = status;
      assert.deepEqual(await store.refresh(), { ok: true });
      const current = store.getSnapshot();
      assert.equal(current.screen, 'challenge'); assert.equal(current.challengePending, true);
      assert.equal(current.reauthenticating, true); assert.equal(current.emailHint, 'fixture@example.invalid');
      assert.equal(passwords, 1); assert.equal(factors, 0);
    }
    assert.deepEqual(await store.verifyChallenge('123456', 'totp'), { ok: true });
    assert.equal(store.getSnapshot().status.session.id, 'fresh-session');
    assert.equal(store.getSnapshot().reauthenticating, false);
    assert.equal(store.getSnapshot().challengePending, false);
    assert.equal(passwords, 1); assert.equal(factors, 1);
  });

  test('foreground refresh neither completes a rejected reauthentication factor nor revives an ended challenge', async () => {
    const old = account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true,
      session: { id: 'old-session', factorMethod: 'totp' } });
    for (const [code, message, pending] of [
      ['INVALID_CODE', 'native.codeInvalid', true],
      ['INVALID_TWO_FACTOR_COOKIE', 'native.signInAttemptUnavailable', false],
      ['OTP_HAS_EXPIRED', 'native.codeExpired', false],
    ]) {
      const { store, client } = fixture(old);
      await store.refresh(); store.startReauthentication();
      let passwords = 0, factors = 0;
      client.signIn = async () => { passwords++; return { data: { twoFactorRedirect: true } }; };
      client.verifyTotp = async () => { factors++; return { error: { code, status: 401 } }; };
      await store.signIn('fixture@example.invalid', 'synthetic');
      await store.refresh();
      assert.deepEqual(await store.verifyChallenge('123456', 'totp'), { ok: false, message });
      await store.refresh();
      assert.equal(store.getSnapshot().screen, 'challenge');
      assert.equal(store.getSnapshot().challengePending, pending);
      assert.equal(store.getSnapshot().reauthenticating, true);
      assert.equal(passwords, 1); assert.equal(factors, 1);
      if (!pending) {
        assert.deepEqual(await store.verifyChallenge('123456', 'totp'), { ok: false, message: 'native.signInAttemptUnavailable' });
        assert.equal(factors, 1, 'A foreground read cannot revive a challenge the native endpoint rejected.');
      }
    }
  });

  test('a reauthentication intent invalidates an outstanding older native write', async () => {
    const { store, client } = fixture({ state: 'signed-out' }); let release;
    client.signIn = () => new Promise(resolve => { release = resolve; });
    const pending = store.signIn('fixture@example.invalid', 'synthetic');
    store.startReauthentication(); const current = store.getSnapshot();
    release({ data: { twoFactorRedirect: true } }); assert.equal((await pending).ok, false);
    assert.equal(store.getSnapshot(), current); assert.equal(current.screen, 'sign-in');
  });

  test('reauthentication cannot bypass an unconfirmed logout retry', async () => {
    const { store, state } = await enrolled(); state.logoutFails = true;
    await store.logout(); const current = store.getSnapshot(); store.startReauthentication();
    assert.equal(store.getSnapshot(), current); assert.equal(current.logoutUnconfirmed, true);
  });

  test('reauthentication cannot navigate to setup or mutate factors using old setup facts', async () => {
    const { store, state } = await enrolled(); store.startReauthentication();
    const calls = state.calls.length;
    for (const screen of ['setup-complete', 'passkey-setup', 'registration', 'authenticator-setup', 'recovery-codes']) {
      store.navigate(screen); assert.equal(store.getSnapshot().screen, 'sign-in');
    }
    assert.equal((await store.regenerateRecoveryCodes('synthetic')).ok, false);
    assert.equal((await store.addPasskey('Synthetic')).ok, false);
    assert.equal((await store.initializeAuthenticator('synthetic')).ok, false);
    assert.equal(state.calls.length, calls);
  });

  test('a success-shaped sign-in receipt cannot finish reauthentication using the old native session', async () => {
    const { store, client } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
    await store.refresh(); store.startReauthentication();
    client.signIn = async () => ({ data: {} });
    assert.equal((await store.signIn('fixture@example.invalid', 'synthetic')).ok, false);
    assert.equal(store.getSnapshot().reauthenticating, true); assert.equal(store.getSnapshot().screen, 'sign-in');
  });

  test('a seeded reauthentication still requires a live receipt with a different session', async () => {
    const old = account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true,
      session: { id: 'old-session', factorMethod: 'totp' } });
    const { store, client, state } = fixture(old, 'sign-in', old);
    store.invalidate(); // React's effect replay keeps the original sign-in baseline.
    store.startReauthentication();
    assert.equal(store.getSnapshot().status.session.id, 'old-session');
    assert.equal(state.statusReads, 0);
    client.signIn = async () => ({ data: {} });
    assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic'),
      { ok: false, message: 'native.requestUnconfirmed' });
    assert.equal(state.statusReads, 1);
    assert.equal(store.getSnapshot().reauthenticating, true);
    state.status = { ...old, session: { id: 'fresh-session', factorMethod: 'totp' } };
    assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic'), { ok: true });
    assert.equal(state.statusReads, 2);
    assert.equal(store.getSnapshot().status.session.id, 'fresh-session');
    assert.equal(store.getSnapshot().reauthenticating, false);
  });

  test('anonymous email-return and challenge URLs select forms without claiming authentication', async () => {
    for (const screen of ['email-verification', 'challenge']) {
      const { store, state } = fixture({ state: 'signed-out' }, screen);
      await store.refresh();
      assert.equal(store.getSnapshot().screen, screen);
      assert.equal(store.getSnapshot().status.state, 'signed-out');
      assert.deepEqual(state.calls, []);
    }
  });

  test('effect cleanup preserves only the safe anonymous entry intent while clearing old material', async () => {
    for (const screen of ['email-verification', 'challenge']) {
      const { store } = fixture({ state: 'signed-out' }, screen);
      store.invalidate(); await store.refresh();
      assert.equal(store.getSnapshot().screen, screen);
      assert.equal(store.getSnapshot().status.state, 'signed-out');
      assert.equal(store.getSnapshot().totpURI, ''); assert.equal(store.getSnapshot().batch, null);
      assert.equal(store.getSnapshot().challengePending, screen === 'challenge');
    }
  });

  test('ended or unavailable sign-in challenges display restart guidance until the existing Back action', async () => {
    const failures = [
      ['TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', 400, 'native.challengeEnded'],
      ['TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', 429, 'native.challengeEnded'],
      ['INVALID_TWO_FACTOR_COOKIE', 401, 'native.signInAttemptUnavailable'],
      ['TWO_FACTOR_COOKIE_NOT_FOUND', 401, 'native.signInAttemptUnavailable'],
      ['CHALLENGE_NOT_FOUND', 400, 'native.signInAttemptUnavailable'],
      ['OTP_HAS_EXPIRED', 400, 'native.codeExpired'],
    ];
    for (const method of ['totp', 'recovery-code']) {
      for (const [code, status, message] of failures) {
        const { store, client } = fixture({ state: 'signed-out' });
        client.signIn = async () => ({ data: { twoFactorRedirect: true } });
        await store.signIn('fixture@example.invalid', 'synthetic');
        let verifications = 0;
        client[method === 'totp' ? 'verifyTotp' : 'verifyRecoveryCode'] = async () => {
          verifications++; return { error: { code, status } };
        };
        assert.deepEqual(await store.verifyChallenge('123456', method), { ok: false, message });
        assert.equal(store.getSnapshot().screen, 'challenge'); // Local form alert remains mounted.
        assert.equal(store.getSnapshot().challengePending, false);
        assert.equal(store.getSnapshot().status.state, 'signed-out');
        assert.equal((await store.verifyChallenge('123456', method)).message, 'native.signInAttemptUnavailable');
        assert.equal(verifications, 1); // Never resubmit the known dead challenge.
        store.navigate('sign-in'); assert.equal(store.getSnapshot().screen, 'sign-in');
        await store.signIn('fixture@example.invalid', 'synthetic');
        assert.equal(store.getSnapshot().challengePending, true);
        assert.equal((await store.verifyChallenge('123456', method)).message, message);
        assert.equal(verifications, 2); // A fresh sign-in may create a new native attempt.
      }
    }
  });

  test('temporary challenge limits retain the current attempt and allow retry after waiting', async () => {
    for (const code of ['TOO_MANY_REQUESTS', 'ACCOUNT_TEMPORARILY_LOCKED', 'UNKNOWN_HTTP_LIMIT']) {
      const { store, client } = fixture({ state: 'signed-out' });
      client.signIn = async () => ({ data: { twoFactorRedirect: true } });
      await store.signIn('fixture@example.invalid', 'synthetic');
      let verifications = 0;
      client.verifyTotp = async () => { verifications++; return { error: { code, status: 429 }, retryAfterSeconds: 3 }; };
      assert.equal((await store.verifyChallenge('123456', 'totp')).message, 'native.rateLimited');
      assert.equal(store.getSnapshot().screen, 'challenge'); assert.equal(store.getSnapshot().challengePending, true);
      assert(store.getSnapshot().resendAvailableAt > Date.now());
      await store.verifyChallenge('123456', 'totp'); assert.equal(verifications, 2);
    }
  });

  test('passkey ceremony failure retains sign-in or optional setup choices without claiming code expiry', async () => {
    for (const code of ['CHALLENGE_NOT_FOUND', 'INVALID_TWO_FACTOR_COOKIE']) {
      const anonymous = fixture({ state: 'signed-out' }); anonymous.store.navigate('sign-in');
      anonymous.client.signInWithPasskey = async () => ({ error: { code, status: 400 } });
      assert.equal((await anonymous.store.signInWithPasskey()).message, 'native.passkeyRequestUnconfirmed');
      assert.equal(anonymous.store.getSnapshot().screen, 'sign-in');
      assert.equal(anonymous.store.getSnapshot().status.state, 'signed-out');
      const setup = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
        recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
      await setup.store.refresh(); setup.store.navigate('passkey-setup');
      setup.client.addPasskey = async () => ({ error: { code, status: 400 } });
      assert.equal((await setup.store.addPasskey('Fixture')).message, 'native.passkeyRequestUnconfirmed');
      assert.equal(setup.store.getSnapshot().screen, 'passkey-setup');
      assert.equal(setup.store.getSnapshot().status.state, 'authenticated');
      assert.equal(setup.store.getSnapshot().status.hasPasskey, false);
      setup.store.navigate('setup-complete'); assert.equal(setup.store.getSnapshot().screen, 'setup-complete');
    }
  });

  test('authenticated enrollment does not receive sign-in expiry instructions for an unconfirmed ceremony', async () => {
    for (const code of ['CHALLENGE_NOT_FOUND', 'INVALID_TWO_FACTOR_COOKIE', 'OTP_HAS_EXPIRED']) {
      const { store, client } = fixture(); await store.refresh(); await store.initializeAuthenticator('synthetic');
      const before = store.getSnapshot();
      client.verifyTotp = async () => ({ error: { code, status: 400 } });
      assert.equal((await store.verifyAuthenticator('123456')).message, 'native.requestUnconfirmed');
      assert.equal(store.getSnapshot().screen, before.screen);
      assert.equal(store.getSnapshot().status, before.status);
      assert.equal(store.getSnapshot().batch, before.batch);
    }
  });

  test('unknown server failures on registration and sign-in remain unconfirmed without fabricating success', async () => {
    for (const status of [500, 503, 599]) {
      for (const operation of ['register', 'signIn']) {
        const { store, client, state } = fixture({ state: 'signed-out' });
        store.navigate(operation === 'register' ? 'registration' : 'sign-in');
        const initialScreen = store.getSnapshot().screen;
        let nativeCalls = 0;
        client[operation === 'register' ? 'signUp' : 'signIn'] = async () => {
          nativeCalls++; return { error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status } };
        };
        const result = operation === 'register'
          ? await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' })
          : await store.signIn('fixture@example.invalid', 'synthetic');
        assert.deepEqual(result, { ok: false, message: 'native.requestUnconfirmed' });
        assert.equal(store.getSnapshot().screen, initialScreen);
        assert.equal(store.getSnapshot().status.state, 'signed-out');
        assert.equal(store.getSnapshot().challengePending, false);
        assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
        assert.equal(store.getSnapshot().busy, false);
        assert.equal(nativeCalls, 1);
        assert.deepEqual(state.calls, []); // No follow-up native operation or automatic retry.
      }
    }
  });

  test('refresh publishes revocation, its sign-in route and sensitive clearing in one snapshot', async () => {
    const { store, state } = fixture();
    await store.refresh(); await store.initializeAuthenticator('synthetic-password');
    assert(store.getSnapshot().totpURI); assert(store.getSnapshot().batch);
    assert.equal(store.getSnapshot().emailHint, 'fixture@example.invalid');
    const publications = [];
    const unsubscribe = store.subscribe(() => publications.push(store.getSnapshot()));
    state.status = { state: 'signed-out' };
    assert.deepEqual(await store.refresh(), { ok: true });
    unsubscribe();
    assert.equal(publications.length, 1);
    const current = publications[0];
    assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'sign-in');
    assert.equal(current.emailHint, ''); assert.equal(current.challengePending, false);
    assert.equal(current.totpURI, ''); assert.equal(current.batch, null);
    assert.equal(current.loading, false); assert.equal(current.unavailable, false);
    assert.equal(current.logoutUnconfirmed, false);
  });

  test('registration navigation queued after refresh reconciliation survives its outer continuation', async () => {
    const { store, state } = fixture(); await store.refresh();
    state.status = { state: 'signed-out' };
    const publications = [];
    let navigationQueued = false;
    const unsubscribe = store.subscribe(() => {
      const current = store.getSnapshot();
      publications.push({ state: current.status.state, screen: current.screen, emailHint: current.emailHint });
      if (!navigationQueued && current.status.state === 'signed-out') {
        navigationQueued = true;
        // Deliberately exercise the gap between a read's publication and the
        // refresh caller's next microtask; this is not a simulated browser click.
        globalThis.queueMicrotask(() => store.navigate('registration'));
      }
    });
    assert.deepEqual(await store.refresh(), { ok: true });
    unsubscribe();
    assert.deepEqual(publications, [
      { state: 'signed-out', screen: 'sign-in', emailHint: '' },
      { state: 'signed-out', screen: 'registration', emailHint: '' },
    ]);
    assert.equal(store.getSnapshot().screen, 'registration');
  });

  test('confirmed logout followed by registration retains the entry through an anonymous refresh', async () => {
    const { store, state } = await enrolled();
    assert.deepEqual(await store.logout(), { ok: true });
    store.navigate('registration');
    assert.deepEqual(await store.refresh(), { ok: true });
    const current = store.getSnapshot();
    assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'registration');
    assert.equal(current.logoutUnconfirmed, false); assert.equal(current.busy, false);
    assert.equal(current.emailHint, ''); assert.equal(current.challengePending, false);
    assert.equal(current.totpURI, ''); assert.equal(current.batch, null);
    assert.equal(state.calls.filter(call => call === 'signOut').length, 1);
  });

  test('an authenticated read started before logout cannot replace the newer registration entry', async () => {
    const { store, state } = await enrolled();
    const previousAccount = structuredClone(state.status);
    let release;
    state.nextRead = new Promise(resolve => { release = resolve; });
    const stale = store.refresh();
    assert.deepEqual(await store.logout(), { ok: true });
    store.navigate('registration');
    const current = store.getSnapshot();
    release(previousAccount);
    assert.equal((await stale).ok, false);
    assert.equal(store.getSnapshot(), current);
    assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'registration');
    assert.equal(current.unavailable, false); assert.equal(current.busy, false);
  });

  test('fresh authenticated facts and their required route replace an anonymous entry atomically', async () => {
    const stages = [
      { expected: 'email-verification', status: account({ account: { id: 'account-one', email: 'fixture@example.invalid', emailVerified: false } }) },
      { expected: 'authenticator-setup', status: account() },
      { expected: 'recovery-codes', status: account({ authenticator: 'verified', recoveryCodesVersion: firstVersion }) },
      { expected: 'setup-complete', status: account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
        recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }) },
    ];
    for (const { expected, status } of stages) {
      const { store, state } = fixture({ state: 'signed-out' }); await store.refresh();
      store.navigate('registration'); state.status = status;
      const publications = [];
      const unsubscribe = store.subscribe(() => publications.push(store.getSnapshot()));
      assert.deepEqual(await store.refresh(), { ok: true });
      unsubscribe();
      assert.equal(publications.length, 1, expected);
      const current = publications[0];
      assert.equal(current.status.state, 'authenticated', expected);
      assert.equal(current.screen, expected);
      assert.equal(current.emailHint, status.account.email); assert.equal(current.challengePending, false);
      store.navigate('registration'); assert.equal(store.getSnapshot(), current);
    }
  });

  test('anonymous refresh preserves the current native sign-in challenge and its email hint', async () => {
    const { store, client } = fixture({ state: 'signed-out' }); await store.refresh();
    client.signIn = async () => ({ data: { twoFactorRedirect: true } });
    assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic-password'), { ok: true });
    assert.deepEqual(await store.refresh(), { ok: true });
    const current = store.getSnapshot();
    assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'challenge');
    assert.equal(current.challengePending, true); assert.equal(current.emailHint, 'fixture@example.invalid');
    assert.equal(current.totpURI, ''); assert.equal(current.batch, null);
  });

  test('independent provider stores isolate pending reads, invalidation and logout from another account secrets', async () => {
    const first = fixture();
    const second = fixture(account({
      account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true },
      session: { id: 'session-two', factorMethod: null },
    }));
    const secondURI = 'otpauth://totp/Jambo:other?secret=MFRGGZDFMZTWQ2LK&issuer=Jambo';
    second.client.enableAuthenticator = async () => {
      second.state.calls.push('enable');
      second.state.status = { ...second.state.status, authenticator: 'pending', recoveryCodesVersion: nextVersion };
      return { data: { totpURI: secondURI, backupCodes: ['other-account-code'], recoveryCodesVersion: nextVersion } };
    };
    await Promise.all([first.store.refresh(), second.store.refresh()]);
    const enrollmentResults = await Promise.all([
      first.store.initializeAuthenticator('first-synthetic-password'),
      second.store.initializeAuthenticator('second-synthetic-password'),
    ]);
    assert.deepEqual(enrollmentResults, [{ ok: true }, { ok: true }]);
    const firstBeforeRead = first.store.getSnapshot();
    const secondBeforeRead = second.store.getSnapshot();
    assert.equal(firstBeforeRead.batch.accountId, 'account-one');
    assert.equal(secondBeforeRead.batch.accountId, 'account-two');
    assert.equal(firstBeforeRead.totpURI, uri); assert.equal(secondBeforeRead.totpURI, secondURI);
    assert.notEqual(firstBeforeRead.batch.version, secondBeforeRead.batch.version);

    let firstPublications = 0, secondPublications = 0;
    const unsubscribeFirst = first.store.subscribe(() => { firstPublications++; });
    const unsubscribeSecond = second.store.subscribe(() => { secondPublications++; });
    const oldFirstStatus = structuredClone(first.state.status);
    let release;
    first.state.nextRead = new Promise(resolve => { release = resolve; });
    const pendingFirstRead = first.store.refresh();
    assert.equal(first.store.getSnapshot(), firstBeforeRead);
    assert.equal(second.store.getSnapshot(), secondBeforeRead);

    first.store.invalidate();
    first.state.logoutFails = true;
    assert.equal((await first.store.logout()).message, 'native.logoutUnconfirmed');
    assert.equal(first.store.getSnapshot().logoutUnconfirmed, true);
    assert.equal(first.store.getSnapshot().totpURI, ''); assert.equal(first.store.getSnapshot().batch, null);
    assert.equal(second.store.getSnapshot(), secondBeforeRead);
    assert.equal(secondPublications, 0);

    first.state.logoutFails = false;
    assert.deepEqual(await first.store.logout(), { ok: true });
    const firstAfterLogout = first.store.getSnapshot();
    release(oldFirstStatus);
    assert.equal((await pendingFirstRead).ok, false);
    assert.equal(first.store.getSnapshot(), firstAfterLogout);
    assert.equal(firstAfterLogout.status.state, 'signed-out');
    assert.equal(second.store.getSnapshot(), secondBeforeRead);
    assert.equal(secondPublications, 0);
    assert.deepEqual(second.state.calls, ['enable']);
    assert(firstPublications > 0);

    unsubscribeFirst();
    const detachedFirstPublications = firstPublications;
    first.store.navigate('registration');
    const firstAfterNavigation = first.store.getSnapshot();
    assert.equal(firstPublications, detachedFirstPublications);
    assert.deepEqual(await second.store.refresh(), { ok: true });
    assert.equal(secondPublications, 1);
    assert.equal(second.store.getSnapshot().status.account.id, 'account-two');
    assert.equal(second.store.getSnapshot().totpURI, secondURI);
    assert.equal(second.store.getSnapshot().batch, secondBeforeRead.batch);
    assert.deepEqual(second.store.getSnapshot().batch.codes, ['other-account-code']);
    assert.equal(first.store.getSnapshot(), firstAfterNavigation);
    assert.equal(firstPublications, detachedFirstPublications);
    unsubscribeSecond();
  });

  test('provider-facing snapshots stay stable between updates and subscriptions detach from only their own store', async () => {
    const first = fixture({ state: 'signed-out' }), second = fixture({ state: 'signed-out' });
    const emptyServerSnapshot = JSON.stringify(authenticationServerSnapshot);
    const firstInitial = first.store.getSnapshot(), secondInitial = second.store.getSnapshot();
    assert.equal(first.store.getSnapshot(), firstInitial); assert.equal(second.store.getSnapshot(), secondInitial);
    assert.notEqual(firstInitial, secondInitial);
    let firstPublications = 0, secondPublications = 0;
    const unsubscribeFirst = first.store.subscribe(() => { firstPublications++; });
    const unsubscribeSecond = second.store.subscribe(() => { secondPublications++; });

    await first.store.refresh();
    const firstCurrent = first.store.getSnapshot();
    assert.notEqual(firstCurrent, firstInitial); assert.equal(first.store.getSnapshot(), firstCurrent);
    assert.equal(firstPublications, 1); assert.equal(secondPublications, 0);
    assert.equal(second.store.getSnapshot(), secondInitial);
    unsubscribeFirst();
    first.store.navigate('sign-in');
    assert.equal(firstPublications, 1);

    await second.store.refresh();
    const secondCurrent = second.store.getSnapshot();
    assert.notEqual(secondCurrent, secondInitial); assert.equal(second.store.getSnapshot(), secondCurrent);
    assert.equal(secondPublications, 1); assert.equal(firstPublications, 1);
    unsubscribeSecond();
    second.store.navigate('sign-in');
    assert.equal(secondPublications, 1);
    assert.equal(JSON.stringify(authenticationServerSnapshot), emptyServerSnapshot);
  });
});

describe('Development signup policy', async () => {
  const { Headers, Request } = globalThis;
  const [nativeApi, nativeAuth, nativeMemory, nativeCookies] = await Promise.all([
    import(require.resolve('better-auth/api')),
    import(require.resolve('better-auth/minimal')),
    import(require.resolve('better-auth/adapters/memory')),
    import(require.resolve('better-auth/cookies/utils')),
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
});
