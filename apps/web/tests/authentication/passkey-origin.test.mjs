import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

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
const modules = new Map();
for (const name of ['options', 'session-policy', 'passkey-user-verification']) {
  const source = await readFile(path.join(app, `src/server/authentication/${name}.ts`), 'utf8');
  modules.set(`./${name}`, { source: typescript.transpileModule(source, {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
  }).outputText });
}
function load(name) {
  if (name === 'server-only') return {}; // Framework marker only; no plugin mock.
  if (name === 'better-auth/api') return nativeApi;
  if (name === '@better-auth/passkey') return nativePasskey;
  if (name === 'better-auth/plugins/two-factor') return nativeTwoFactor;
  const loaded = modules.get(name);
  assert(loaded, `Unexpected origin-test dependency: ${name}`);
  if (!loaded.exports) {
    loaded.exports = {};
    new Function('require', 'exports', 'module', loaded.source)(load, loaded.exports, loaded);
  }
  return loaded.exports;
}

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
});
