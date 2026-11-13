import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  approveSyntheticStaff,
  beginSyntheticBrowserRun,
  cleanupSyntheticAccounts,
  cleanupSyntheticBrowserRun,
  completeSyntheticBrowserRun,
  getSyntheticBrowserPlan,
  observeSyntheticBrowserVerification,
  provisionSyntheticFounders,
  recordSyntheticBrowserRequest,
  registerSyntheticBrowserSession,
  seedSyntheticAccounts,
  validateLocalRuntimeUrl,
  validateSyntheticBrowserNativeRequests,
  validateSyntheticBrowserOrigin,
} from '../../scripts/prepare-local-tax-filing-cases.mjs';

const { Headers } = globalThis;

describe('Local target guards', () => {
  test('local preparation rejects remote, ambiguous and other application targets before SQL', () => {
    const valid = 'postgresql://jambo_web_local:synthetic@127.0.0.1:5433/jambo_finance_development';
    assert.equal(validateLocalRuntimeUrl(valid), valid);
    for (const value of [undefined, '', 'not-a-url', valid.replace('127.0.0.1', 'localhost'),
      valid.replace('127.0.0.1', '192.0.2.1'), valid.replace('5433', '5432'),
      valid.replace('jambo_finance_development', 'production'), valid.replace('jambo_web_local', 'postgres'),
      valid.replace(':synthetic', ''), `${valid}?sslmode=disable`, `${valid}#other`,
      valid.replace('postgresql:', 'https:')]) {
      assert.throws(() => validateLocalRuntimeUrl(value), { code: 'EXACT_LOCAL_RUNTIME_URL_REQUIRED' });
    }
  });

  test('synthetic founder provisioning refuses fabricated account manifests before connecting', async () => {
    await assert.rejects(provisionSyntheticFounders({ accounts: { founders: ['real-user-id'] } }),
      { code: 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED' });
    await assert.rejects(approveSyntheticStaff({ accounts: {} }),
      { code: 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED' });
    await assert.rejects(cleanupSyntheticAccounts({ accounts: {}, caseIds: [] }),
      { code: 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED' });
  });

  test('native account setup requires captured mail and a loopback browser origin before connecting', async () => {
    await assert.rejects(seedSyntheticAccounts({}), { code: 'CAPTURED_NATIVE_AUTH_REQUIRED' });
    const config = { auth: { handler() {}, api: { getSession() {} } }, takeVerificationUrl() {} };
    for (const origin of ['https://production.example', 'http://localhost:3000', 'http://127.0.0.1',
      'http://127.0.0.1:3000/another', 'http://127.0.0.1:3000/?other=1']) {
      await assert.rejects(seedSyntheticAccounts({ ...config, origin }), { code: 'LOOPBACK_BROWSER_ORIGIN_REQUIRED' });
    }
  });
});

describe('Synthetic browser ledger', () => {
  test('browser inventory accepts exact local origins and rejects normalized aliases or URL credentials', () => {
    for (const origin of ['http://localhost:3421', 'http://127.0.0.1:3421']) {
      assert.equal(validateSyntheticBrowserOrigin(origin), origin);
    }
    for (const origin of [undefined, '', 'http://localhost', 'http://127.0.0.1:80', 'https://localhost:3421',
      'http://127.1:3421', 'http://2130706433:3421', 'http://127.000.000.001:3421',
      'http://LOCALHOST:3421', 'http://localhost.:3421', 'http://[::1]:3421',
      'http://192.0.2.1:3421', 'http://sub.localhost:3421', 'http://localhost:3421/',
      'http://localhost:3421/other', 'http://localhost:3421?other=1', 'http://localhost:3421#other',
      'http://operator:secret@localhost:3421']) {
      assert.throws(() => validateSyntheticBrowserOrigin(origin), { code: 'LOOPBACK_BROWSER_ORIGIN_REQUIRED' });
    }
  });

  test('native request ledger canonicalizes only installed, explicitly supported Auth paths', () => {
    const paths = ['/sign-up/email', '/sign-in/email', '/send-verification-email', '/verify-email', '/sign-out',
      '/email-otp/send-verification-otp', '/email-otp/verify-email',
      '/get-session', '/two-factor/enable', '/two-factor/get-totp-uri', '/two-factor/verify-totp',
      '/two-factor/generate-backup-codes', '/two-factor/verify-backup-code', '/passkey/generate-register-options',
      '/passkey/verify-registration', '/passkey/generate-authenticate-options', '/passkey/verify-authentication'];
    const requests = paths.map((path, index) => ({ key: ['founder-1', 'founder-2', 'client', 'staff'][index % 4],
      path: index % 2 ? `/api/auth${path}` : path }));
    const result = validateSyntheticBrowserNativeRequests(requests);
    assert.deepEqual(result.map((row) => row.path), paths);
    assert.equal(Object.isFrozen(result), true);
    assert.ok(result.every(Object.isFrozen));
    requests[0].path = '/delete-user';
    assert.equal(result[0].path, '/sign-up/email');
  });

  test('native ledger refuses wildcards, foreign IP claims, malformed arrays and hidden path suffixes', () => {
    for (const path of ['/api/authentication/sign-in/email', '/api/auth//sign-in/email',
      '/api/auth/sign-in/email?next=other', '/api/auth/sign-in/email#other', '/api/auth/../sign-in/email',
      '/api/auth/%73ign-in/email', '/api/auth/sign-in/email/', '/api/auth/sign-in/email/extra',
      '/two-factor/unknown', '/delete-user', 'https://localhost:3421/api/auth/sign-in/email']) {
      assert.throws(() => validateSyntheticBrowserNativeRequests([{ key: 'client', path }]),
        { code: 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED' });
    }
    for (const value of [null, {}, 'requests', new Array(1), new Array(513).fill({ key: 'client', path: '/get-session' }),
      [null], [[]], [{ key: 'founder', path: '/get-session' }], [{ key: 'client', path: 1 }],
      [{ key: 'client', path: '/get-session', ip: '192.0.2.1' }]]) {
      assert.throws(() => validateSyntheticBrowserNativeRequests(value), { code: 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED' });
    }
  });

  test('fabricated or serialized run handles cannot expose plans, register identities, provision or clean', async () => {
    let nativeCalls = 0;
    const auth = { api: { getSession() { nativeCalls += 1; return { user: { id: 'claimed-founder' } }; } } };
    for (const run of [undefined, null, {}, { runId: 'claimed-run' }, Object.freeze({ runId: 'claimed-run' })]) {
      assert.throws(() => getSyntheticBrowserPlan(run), { code: 'CURRENT_SYNTHETIC_BROWSER_RUN_REQUIRED' });
      for (const work of [
        () => recordSyntheticBrowserRequest({ run, key: 'founder-1', path: '/sign-up/email' }),
        () => registerSyntheticBrowserSession({ run, auth, headers: new Headers({ origin: 'http://localhost:3421', cookie: 'synthetic=only' }) }),
        () => completeSyntheticBrowserRun({ run }),
        () => observeSyntheticBrowserVerification({ run }),
        () => cleanupSyntheticBrowserRun({ run, caseIds: [], verificationIds: ['claimed-row'], rateLimitKeys: ['claimed-key'] }),
      ]) await assert.rejects(work, { code: 'CURRENT_SYNTHETIC_BROWSER_RUN_REQUIRED' });
    }
    assert.equal(nativeCalls, 0);
  });

  test('invalid startup fails before local settings, database or native-handler use', async () => {
    await assert.rejects(() => beginSyntheticBrowserRun({ origin: 'https://production.example' }),
      { code: 'LOOPBACK_BROWSER_ORIGIN_REQUIRED' });
    await assert.rejects(() => beginSyntheticBrowserRun({ origin: 'http://localhost:3421', onProgress: false }),
      { code: 'SYNTHETIC_PROGRESS_CALLBACK_REQUIRED' });
  });
});
