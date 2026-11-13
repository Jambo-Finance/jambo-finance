import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { URL, fileURLToPath } from 'node:url';

const { Request } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const [nativeAuth, nativeApi, nativeMemory, nativePasskey, nativeTwoFactor] = await Promise.all([
  import(requireApp.resolve('better-auth/minimal')),
  import(requireApp.resolve('better-auth/api')),
  import(requireApp.resolve('better-auth/adapters/memory')),
  import(requireApp.resolve('@better-auth/passkey')),
  import(requireApp.resolve('better-auth/plugins/two-factor')),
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
