import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const { Request, Response } = globalThis;
const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const native = {
  'better-auth/react': require('better-auth/react'),
  'better-auth/client/plugins': require('better-auth/client/plugins'),
  '@better-auth/passkey/client': require('@better-auth/passkey/client'),
};
const compiled = new Map();
for (const name of ['authentication-client', 'passkey-enrollment-contract']) {
  const source = await readFile(new URL(`../../src/features/authentication/${name}.ts`, import.meta.url), 'utf8');
  compiled.set(`./${name}`, { source: ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText });
}
function load(name) {
  if (Object.hasOwn(native, name)) return native[name];
  const record = compiled.get(name); assert(record, `Unexpected enrollment transport import: ${name}`);
  if (!record.exports) {
    record.exports = {};
    new Function('module', 'exports', 'require', record.source)(record, record.exports, load);
  }
  return record.exports;
}

test('installed native passkey client sends the same displayed-viewer assertion on options GET and verification POST', async () => {
  const { createAuthenticationClient } = load('./authentication-client');
  const { passkeyEnrollmentHeaders } = load('./passkey-enrollment-contract');
  const saved = Object.fromEntries(['fetch', 'window', 'navigator', 'PublicKeyCredential'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const requests = [];
  let ceremonyCalls = 0;
  const buffer = value => Uint8Array.from(value).buffer;
  try {
    // The installed SimpleWebAuthn conversion/client stays real. Only the
    // operating-system credential ceremony and HTTP boundary are substitutes.
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { PublicKeyCredential: class {} } });
    Object.defineProperty(globalThis, 'PublicKeyCredential', { configurable: true, value: class {} });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      credentials: { async create({ publicKey }) {
        ceremonyCalls++;
        assert(publicKey.challenge instanceof ArrayBuffer);
        return { id: 'c3ludGhldGljLWNyZWRlbnRpYWw', rawId: buffer([1, 2, 3]), type: 'public-key',
          response: { clientDataJSON: buffer([4, 5]), attestationObject: buffer([6, 7]), getTransports: () => ['internal'] },
          getClientExtensionResults: () => ({}), authenticatorAttachment: 'platform' };
      } },
    } });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      requests.push({ path: url.pathname, method: request.method, headers: request.headers, credentials: request.credentials });
      assert.equal(url.origin, 'https://enrollment-transport.example.invalid');
      if (url.pathname === '/api/auth/passkey/generate-register-options') return Response.json({
        challenge: 'Y2hhbGxlbmdl', rp: { id: url.hostname, name: 'Synthetic transport' },
        user: { id: 'dXNlcg', name: 'Synthetic', displayName: 'Synthetic' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60_000,
      });
      assert.equal(url.pathname, '/api/auth/passkey/verify-registration', 'Unexpected HTTP is forbidden.');
      const body = await request.json();
      assert.equal(body.name, 'Settings device'); assert.equal(body.response.type, 'public-key');
      return Response.json({ id: 'saved-native-key', userId: 'displayed-user' });
    };
    const result = await createAuthenticationClient('https://enrollment-transport.example.invalid')
      .addPasskey('Settings device', { userId: 'displayed-user', sessionId: 'displayed-session' });
    assert.equal(result.error, undefined, JSON.stringify({ error: result.error, requests: requests.map(({ path }) => path), ceremonyCalls }));
    assert.equal(result.data.id, 'saved-native-key');
    assert.equal(ceremonyCalls, 1);
    assert.deepEqual(requests.map(({ path, method }) => ({ path, method })), [
      { path: '/api/auth/passkey/generate-register-options', method: 'GET' },
      { path: '/api/auth/passkey/verify-registration', method: 'POST' },
    ]);
    for (const request of requests) {
      assert.equal(request.headers.get(passkeyEnrollmentHeaders.userId), 'displayed-user');
      assert.equal(request.headers.get(passkeyEnrollmentHeaders.sessionId), 'displayed-session');
      assert.equal(request.credentials, 'include');
    }
  } finally {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
