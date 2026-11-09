import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const typescript = require('typescript');
const { Request, URL } = globalThis;
const [nativeAuth, nativeMemory, nativeApi, nativePasskey, nativeTwoFactor] = await Promise.all([
  import(require.resolve('better-auth/minimal')),
  import(require.resolve('better-auth/adapters/memory')),
  import(require.resolve('better-auth/api')),
  import(require.resolve('@better-auth/passkey')),
  import(require.resolve('better-auth/plugins/two-factor')),
]);
const modules = new Map();
for (const name of ['options', 'session-policy']) {
  const source = await readFile(new URL(`../../src/server/authentication/${name}.ts`, import.meta.url), 'utf8');
  modules.set(`./${name}`, { source: typescript.transpileModule(source, {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
  }).outputText });
}
function load(name) {
  if (name === 'better-auth/api') return nativeApi;
  if (name === '@better-auth/passkey') return nativePasskey;
  if (name === 'better-auth/plugins/two-factor') return nativeTwoFactor;
  const loaded = modules.get(name);
  assert(loaded, `Unexpected rate-limit fixture dependency: ${name}`);
  if (!loaded.exports) {
    loaded.exports = {};
    new Function('require', 'exports', 'module', loaded.source)(load, loaded.exports, loaded);
  }
  return loaded.exports;
}
const { authenticationOptions } = load('./options');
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
