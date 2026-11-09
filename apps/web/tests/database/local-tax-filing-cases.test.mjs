import assert from 'node:assert/strict';
import test from 'node:test';
import { approveSyntheticStaff, cleanupSyntheticAccounts, provisionSyntheticFounders,
  seedSyntheticAccounts, validateLocalRuntimeUrl }
  from '../../scripts/prepare-local-tax-filing-cases.mjs';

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
