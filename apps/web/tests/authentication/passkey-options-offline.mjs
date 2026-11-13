import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Real pinned middleware/dispatch, in-memory persistence and test-owned native
// option responses. No private settings, PostgreSQL or network listeners.
const { Headers, Request, URL } = globalThis;
const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(testDirectory, '../..');
const require = createRequire(path.join(app, 'package.json'));
const kitRequire = createRequire(await fs.realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const apiUrl = pathToFileURL(require.resolve('better-auth/api')).href;
const { APIError, createAuthEndpoint, isAPIError } = await import(apiUrl);
const { betterAuth } = await import(pathToFileURL(require.resolve('better-auth/minimal')));
const { memoryAdapter } = await import(pathToFileURL(require.resolve('better-auth/adapters/memory')));
const packageVersion = JSON.parse(await fs.readFile(path.resolve(path.dirname(require.resolve('better-auth')), '../package.json'), 'utf8')).version;
assert.equal(packageVersion, '1.7.19');
const source = path.join(app, 'src/server/authentication/passkey-user-verification.ts');
const sourceHash = createHash('sha256').update(await fs.readFile(source)).digest('hex');
let networkAttempts = 0;
const blockNetwork = () => {
  networkAttempts++;
  throw new Error('Network is forbidden in offline passkey-options checks');
};
globalThis.fetch = blockNetwork;
for (const name of ['node:net', 'node:tls', 'node:http', 'node:https', 'node:dgram']) {
  const builtin = require(name);
  for (const method of ['connect', 'createConnection', 'createServer', 'request', 'get', 'createSocket']) {
    if (typeof builtin[method] === 'function') builtin[method] = blockNetwork;
  }
}
require('node:net').Socket.prototype.connect = blockNetwork;

const bundled = await build({
  stdin: {
    contents: "export { requirePasskeyUserVerificationOptions } from './passkey-user-verification';",
    sourcefile: 'passkey-options-offline-entry.ts', loader: 'ts', resolveDir: path.dirname(source),
  },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
  plugins: [{ name: 'offline-passkey-options-boundary', setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'offline' }));
    builder.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({ contents: '', loader: 'js' }));
    builder.onResolve({ filter: /^better-auth\/api$/ }, () => ({ path: apiUrl, external: true }));
  } }],
});
const { requirePasskeyUserVerificationOptions } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`
);

const origin = 'https://passkey-options-fixture.example.test';
const options = Object.freeze({
  challenge: 'native-challenge-preserved',
  rpId: new URL(origin).hostname,
  userVerification: 'preferred',
  timeout: 60_000,
  allowCredentials: [{ id: 'credential-preserved', type: 'public-key', transports: ['internal'] }],
  extensions: { appid: origin },
  futureNativeField: { preserved: true },
});
const state = { response: options, nativeError: false };
const nativePlugin = {
  id: 'offline-native-options-fixture',
  endpoints: {
    generatePasskeyAuthenticationOptions: createAuthEndpoint('/passkey/generate-authenticate-options', {
      method: 'GET',
    }, async (context) => {
      if (state.nativeError) {
        throw new APIError('BAD_REQUEST', { code: 'NATIVE_OPTIONS_REJECTED', message: 'Fixture options rejected.' });
      }
      await context.setSignedCookie('offline_passkey_challenge', 'opaque-fixture-reference', context.context.secret, {
        path: '/api/auth', httpOnly: true, secure: true, sameSite: 'lax', maxAge: 300,
      });
      context.setHeader('x-native-options', 'preserved');
      context.setHeader('cache-control', 'private, no-store');
      return context.json(state.response);
    }),
    unrelated: createAuthEndpoint('/offline-unrelated', { method: 'GET' }, async (context) =>
      context.json({ userVerification: 'preferred', marker: 'unrelated-preserved' })),
    registrationOptions: createAuthEndpoint('/passkey/generate-register-options', { method: 'GET' }, async (context) =>
      context.json({ authenticatorSelection: { userVerification: 'preferred' }, marker: 'registration-preserved' })),
  },
};
const auth = betterAuth({
  baseURL: origin,
  secret: 'synthetic-offline-passkey-options-fixture-secret-64-characters-only-12345',
  database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
  plugins: [nativePlugin, requirePasskeyUserVerificationOptions()],
  rateLimit: { enabled: false },
  logger: { disabled: true },
});
const headers = new Headers({ origin });
const cases = [];
async function check(name, task) {
  await task();
  cases.push({ name, passed: true });
}
async function httpOptions(requestHeaders = headers) {
  return auth.handler(new Request(`${origin}/api/auth/passkey/generate-authenticate-options`, { headers: requestHeaders }));
}
function assertNativeHeaders(responseHeaders) {
  const cookies = responseHeaders.getSetCookie();
  assert.equal(cookies.length, 1, 'The native challenge cookie must not be dropped or duplicated');
  assert.match(cookies[0], /^offline_passkey_challenge=/);
  assert.match(cookies[0], /HttpOnly/i);
  assert.equal(responseHeaders.get('x-native-options'), 'preserved');
  assert.equal(responseHeaders.get('cache-control'), 'private, no-store');
}
const requiredOptions = { ...options, userVerification: 'required' };

await check('HTTP options require UV and preserve native fields, headers and challenge cookie', async () => {
  const response = await httpOptions();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), requiredOptions);
  assertNativeHeaders(response.headers);
  assert.equal(options.userVerification, 'preferred', 'The native options object must not be mutated');
  const nearbyHeaders = new Headers(headers);
  nearbyHeaders.set('x-jambo-finance-passkey-device', 'nearby');
  const nearby = await httpOptions(nearbyHeaders);
  assert.equal(nearby.status, 200);
  assert.deepEqual(await nearby.json(), { ...requiredOptions, hints: ['hybrid'] });
  assertNativeHeaders(nearby.headers);
});
await check('direct raw API returns required UV with every other option unchanged', async () => {
  assert.deepEqual(await auth.api.generatePasskeyAuthenticationOptions({ headers }), requiredOptions);
});
await check('direct asResponse API preserves native cookie/header behavior', async () => {
  const response = await auth.api.generatePasskeyAuthenticationOptions({ headers, asResponse: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), requiredOptions);
  assertNativeHeaders(response.headers);
});
await check('direct header/status API preserves response metadata', async () => {
  const response = await auth.api.generatePasskeyAuthenticationOptions({ headers, returnHeaders: true, returnStatus: true });
  assert(response.status === undefined || response.status === 200);
  assert.deepEqual(response.response, requiredOptions);
  assertNativeHeaders(response.headers);
});

state.nativeError = true;
await check('HTTP native APIError retains its original status and body', async () => {
  const response = await httpOptions();
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'NATIVE_OPTIONS_REJECTED');
  assert.equal(response.headers.getSetCookie().length, 0);
});
await check('direct raw native APIError remains a native rejection', async () => {
  await assert.rejects(() => auth.api.generatePasskeyAuthenticationOptions({ headers }),
    (error) => isAPIError(error) && error.statusCode === 400 && error.body.code === 'NATIVE_OPTIONS_REJECTED');
});
await check('direct asResponse native APIError retains HTTP status400', async () => {
  const response = await auth.api.generatePasskeyAuthenticationOptions({ headers, asResponse: true });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'NATIVE_OPTIONS_REJECTED');
});
state.nativeError = false;

await check('unrelated HTTP endpoint remains unchanged', async () => {
  const response = await auth.handler(new Request(`${origin}/api/auth/offline-unrelated`, { headers }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { userVerification: 'preferred', marker: 'unrelated-preserved' });
});
await check('unrelated direct API endpoint remains unchanged', async () => {
  assert.deepEqual(await auth.api.unrelated({ headers }), { userVerification: 'preferred', marker: 'unrelated-preserved' });
});
await check('registration options are outside this sign-in policy hook', async () => {
  const response = await auth.handler(new Request(`${origin}/api/auth/passkey/generate-register-options`, { headers }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticatorSelection: { userVerification: 'preferred' }, marker: 'registration-preserved' });
});

const malformed = [
  ['null', null],
  ['array', []],
  ['missing challenge', { rpId: options.rpId }],
  ['blank challenge', { challenge: ' ', rpId: options.rpId }],
  ['non-string challenge', { challenge: 42, rpId: options.rpId }],
  ['missing RP ID', { challenge: options.challenge }],
  ['blank RP ID', { challenge: options.challenge, rpId: ' ' }],
  ['non-string RP ID', { challenge: options.challenge, rpId: 42 }],
];
const originalError = console.error;
let withheldNativeErrors = 0;
console.error = () => { withheldNativeErrors++; };
try {
  for (const [label, response] of malformed) {
    state.response = response;
    await check(`malformed ${label} aborts HTTP success and both direct forms`, async () => {
      const result = await httpOptions();
      assert.equal(result.status, 500, 'Malformed successful options must not remain HTTP200');
      const body = await result.text();
      assert(!body.includes(options.challenge));
      assert(!body.includes('preferred'));
      for (const direct of [{ headers }, { headers, asResponse: true }]) {
        await assert.rejects(() => auth.api.generatePasskeyAuthenticationOptions(direct), (error) =>
          error instanceof Error && !isAPIError(error) &&
          error.message === 'Passkey authentication options could not be confirmed.');
      }
    });
  }
} finally {
  console.error = originalError;
}
assert.equal(networkAttempts, 0);
assert.equal(createHash('sha256').update(await fs.readFile(source)).digest('hex'), sourceHash);
console.log(JSON.stringify({
  status: 'PASS', node: process.version, betterAuth: packageVersion, count: cases.length, cases,
  sourceHash, networkAttempts, withheldNativeErrors,
  method: 'Saved options-policy source and real Better Auth middleware/HTTP/direct dispatch with in-memory storage and test-owned option/error endpoints.',
  limitations: ['No database, native WebAuthn ceremony, browser/device, public route or deployment acceptance. Rate limiting is disabled only in this offline dispatcher contract.'],
}, null, 2));
